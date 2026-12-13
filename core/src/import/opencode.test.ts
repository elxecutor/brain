import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBrain } from "../db.js";
import { importOpencode } from "./opencode.js";
import { ingestOpencode } from "./ingest.js";
import { archiveRaw } from "./raw.js";

test("imports legacy-only databases, preserving empty turns and complete tool output", () => {
  const home = mkdtempSync("/tmp/opencode/brain-import-test-");
  const sourcePath = join(home, "source.db");
  const source = new Database(sourcePath);
  source.exec(`
    CREATE TABLE session (id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1);
  `);
  const message = source.prepare("INSERT INTO message VALUES (?, 's', ?, ?)");
  const part = source.prepare("INSERT INTO part VALUES (?, ?, 's', ?, ?)");
  message.run("u1", 1, JSON.stringify({ role: "user" }));
  message.run("a1", 2, JSON.stringify({ role: "assistant" }));
  message.run("u2", 3, JSON.stringify({ role: "user" }));
  part.run("p1", "u1", 1, JSON.stringify({ type: "text", text: "  keep whitespace  \n" }));
  const output = "x".repeat(4 * 1024 * 1024 + 1);
  part.run("p2", "a1", 2, JSON.stringify({ type: "tool", callID: "call", tool: "bash", state: { output } }));
  source.close();

  const db = openBrain(join(home, "brain"));
  try {
    const report = importOpencode(db, { sourcePath });
    expect(report.turns).toBe(2);
    expect(report.textless).toBe(1);
    expect(report.tools).toBe(1);
    expect(report.rawSeen).toBe(6);
    expect(report.rawInserted).toBe(6);
    const conversation = db.prepare("SELECT user_text FROM trace WHERE kind = 'conversation'").get() as { user_text: string };
    expect(conversation.user_text).toBe("  keep whitespace  \n");
    const tool = db.prepare("SELECT user_text FROM trace WHERE kind = 'tool'").get() as { user_text: string };
    expect(tool.user_text).toBe(`[tool:bash] ${output}`);
    const second = importOpencode(db, { sourcePath });
    expect(second.turns).toBe(2);
    expect(second.rawInserted).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS count FROM trace").get() as { count: number }).count).toBe(3);
    const archived = db.prepare("SELECT row_json FROM raw_record WHERE table_name = 'part' AND record_key = ?").get(JSON.stringify(["p2"])) as { row_json: string };
    expect(JSON.parse(JSON.parse(archived.row_json).data).state.output).toBe(output);
    const changedSource = new Database(sourcePath);
    changedSource.prepare("UPDATE part SET data = ? WHERE id = 'p1'").run(
      JSON.stringify({ type: "text", text: "corrected" }),
    );
    changedSource.close();
    expect(importOpencode(db, { sourcePath }).rawInserted).toBe(1);
    const versions = db.prepare("SELECT COUNT(*) AS count FROM raw_record WHERE table_name = 'part' AND record_key = ?").get(JSON.stringify(["p1"])) as { count: number };
    expect(versions.count).toBe(2);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("stores local attachment bytes and reports missing files", () => {
  const home = mkdtempSync("/tmp/opencode/brain-attachment-test-");
  const sourcePath = join(home, "source.db");
  const allowed = join(home, "allowed");
  mkdirSync(allowed);
  const file = join(allowed, "attachment.bin");
  writeFileSync(join(home, "auth.json"), "fixture credential");
  const bytes = Buffer.from([0, 1, 127, 255]);
  writeFileSync(file, bytes);
  const source = new Database(sourcePath);
  source.exec(`
    CREATE TABLE session (id TEXT, time_created INTEGER, directory TEXT);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1, '/etc');
    INSERT INTO message VALUES ('u', 's', 1, '{"role":"user"}');
  `);
  const part = source.prepare("INSERT INTO part VALUES (?, 'u', 's', 1, ?)");
  part.run("p1", JSON.stringify({ type: "file", url: pathToFileURL(file).href }));
  part.run("p2", JSON.stringify({ type: "file", url: pathToFileURL(join(allowed, "missing")).href }));
  part.run("p3", JSON.stringify({ type: "file", url: "file:///etc/hostname" }));
  symlinkSync(file, join(allowed, "link"));
  part.run("p4", JSON.stringify({ type: "file", url: pathToFileURL(join(allowed, "link")).href }));
  part.run("p5", JSON.stringify({ type: "file", url: pathToFileURL(join(home, "auth.json")).href }));
  source.close();
  const db = openBrain(join(home, "brain"));
  try {
    const defaultResult = importOpencode(db, { sourcePath });
    expect(defaultResult.attachments?.stored).toBe(0);
    expect(defaultResult.attachments?.blocked).toBe(5);
    expect((db.prepare("SELECT COUNT(*) AS count FROM raw_attachment").get() as { count: number }).count).toBe(0);
    const result = importOpencode(db, { sourcePath, allowRoots: [allowed] });
    expect(result.attachments?.stored).toBe(1);
    expect(result.attachments?.missing).toBe(1);
    expect(result.attachments?.blocked).toBe(2);
    expect(result.attachments?.unsupported).toBe(1);
    const row = db.prepare("SELECT content FROM raw_attachment").get() as { content: Uint8Array };
    expect(Buffer.from(row.content)).toEqual(bytes);
    expect(importOpencode(db, { sourcePath, allowRoots: [allowed] }).attachments?.stored).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS count FROM raw_attachment").get() as { count: number }).count).toBe(1);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("raw archiving encodes blobs and retains later versions", () => {
  const home = mkdtempSync("/tmp/opencode/brain-rollback-test-");
  const source = new Database(":memory:");
  source.exec(`
    CREATE TABLE session_v2 (id TEXT, time_created INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, data BLOB);
    ALTER TABLE session_message ADD COLUMN large INTEGER;
    INSERT INTO session_v2 VALUES ('s', 1);
    INSERT INTO session_message VALUES ('m', 's', X'00FF', 9223372036854775807);
  `);
  const db = openBrain(home);
  try {
    expect(archiveRaw(source, db, "/fixture", {}).encoded).toBe(2);
    const row = db.prepare("SELECT row_json FROM raw_record WHERE table_name = 'session_message'").get() as { row_json: string };
    expect(JSON.parse(row.row_json).data).toEqual({ $sqlite: "blob", base64: "AP8=" });
    expect(JSON.parse(row.row_json).large).toEqual({ $sqlite: "integer", value: "9223372036854775807" });
    source.prepare("UPDATE session_message SET data = ? WHERE id = 'm'").run("repaired");
    const retry = archiveRaw(source, db, "/fixture", {});
    expect(retry.inserted).toBe(1);
  } finally {
    source.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI ingest advances the watermark and adds only new sessions", () => {
  const home = mkdtempSync("/tmp/opencode/brain-cli-ingest-");
  const sourcePath = join(home, "source.db");
  const brainHome = join(home, "brain");
  const source = new Database(sourcePath);
  source.exec(`CREATE TABLE session_v2 (id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session_v2 VALUES ('s1', 100, 100);
    INSERT INTO session_message VALUES ('u1', 's1', 'user', 0, 100, 100, '{"text":"first"}');`);
  source.close();
  const db = openBrain(brainHome);
  db.close();
  const run = (command: string) =>
    Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "../../../cli/src/main.ts"), command, "opencode", "--db", sourcePath, "--json"],
      env: { ...process.env, BRAIN_HOME: brainHome },
      stdout: "pipe",
      stderr: "pipe",
    });
  try {
    const first = run("import");
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout.toString()).watermark).toBe(100);
    const sourceWriter = new Database(sourcePath);
    sourceWriter.exec(`INSERT INTO session_v2 VALUES ('s2', 200, 200);
      INSERT INTO session_message VALUES ('u2', 's2', 'user', 0, 200, 200, '{"text":"second"}');`);
    sourceWriter.close();
    const second = run("ingest");
    expect(second.exitCode).toBe(0);
    const report = JSON.parse(second.stdout.toString());
    expect(report.watermarkBefore).toBe(100);
    expect(report.watermarkAfter).toBe(200);
    expect(report.addedTotal).toBe(1);
    const third = run("ingest");
    expect(third.exitCode).toBe(0);
    expect(JSON.parse(third.stdout.toString()).addedTotal).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI accepts multiple explicit attachment roots", () => {
  const home = mkdtempSync("/tmp/opencode/brain-cli-roots-");
  const sourcePath = join(home, "source.db");
  const brainHome = join(home, "brain");
  const roots = [join(home, "one"), join(home, "two")];
  for (const root of roots) {
    mkdirSync(root);
    writeFileSync(join(root, "file"), root);
  }
  const source = new Database(sourcePath);
  source.exec(`CREATE TABLE session (id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1);
    INSERT INTO message VALUES ('u', 's', 1, '{"role":"user"}');`);
  const insert = source.prepare("INSERT INTO part VALUES (?, 'u', 's', 1, ?)");
  roots.forEach((root, index) => insert.run(String(index), JSON.stringify({ type: "file", url: pathToFileURL(join(root, "file")).href })));
  source.close();
  const db = openBrain(brainHome);
  db.close();
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "../../../cli/src/main.ts"), "import", "opencode", "--db", sourcePath, "--allow-root", roots[0], `--allow-root=${roots[1]}`, "--json"],
      env: { ...process.env, BRAIN_HOME: brainHome },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString()).attachments.stored).toBe(2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});


test("shorter replay preserves answer and retry succeeds", () => {
  const home = mkdtempSync("/tmp/opencode/brain-replay-");
  const sourcePath = join(home, "source.db");
  const source = new Database(sourcePath);
  source.exec(`CREATE TABLE session (id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1);
    INSERT INTO message VALUES ('u', 's', 1, '{"role":"user"}'), ('a', 's', 2, '{"role":"assistant"}');
    INSERT INTO part VALUES ('p', 'a', 's', 2, '{"type":"text","text":"long answer"}');`);
  const db = openBrain(join(home, "brain"));
  try {
    importOpencode(db, { sourcePath });
    source.prepare("UPDATE part SET data = ?").run(JSON.stringify({ type: "text", text: "short" }));
    expect(importOpencode(db, { sourcePath }).replayConflicts).toBe(1);
    expect(importOpencode(db, { sourcePath }).replayConflicts).toBe(1);
    expect((db.prepare("SELECT assistant_text FROM trace").get() as { assistant_text: string }).assistant_text).toBe("long answer");
  } finally {
    source.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("projection failure rolls back all traces while raw rows remain and source unlocks", () => {
  const home = mkdtempSync("/tmp/opencode/brain-projection-");
  const sourcePath = join(home, "source.db");
  const source = new Database(sourcePath);
  source.exec(`CREATE TABLE session (id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1);
    INSERT INTO message VALUES ('u1', 's', 1, '{"role":"user"}'), ('u2', 's', 2, '{"role":"user"}');`);
  const db = openBrain(join(home, "brain"));
  try {
    db.exec("CREATE TRIGGER fail_projection BEFORE INSERT ON trace WHEN new.external_id = 'u2' BEGIN SELECT RAISE(ABORT, 'failure'); END");
    expect(() => importOpencode(db, { sourcePath })).toThrow("failure");
    expect((db.prepare("SELECT COUNT(*) AS n FROM trace").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM raw_record").get() as { n: number }).n).toBe(3);
    source.exec("BEGIN EXCLUSIVE; COMMIT");
    db.exec("DROP TRIGGER fail_projection");
    expect(importOpencode(db, { sourcePath }).turns).toBe(2);
  } finally {
    source.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a stable source id dedupes the archive when the database moves", () => {
  const home = mkdtempSync("/tmp/opencode/brain-source-id-");
  const firstPath = join(home, "first.db");
  const secondPath = join(home, "second.db");
  const source = new Database(firstPath);
  source.exec(`CREATE TABLE session (id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1);
    INSERT INTO message VALUES ('u', 's', 1, '{"role":"user"}');`);
  source.close();
  copyFileSync(firstPath, secondPath);
  const db = openBrain(join(home, "brain"));
  try {
    const first = importOpencode(db, { sourcePath: firstPath });
    expect(first.rawInserted).toBe(2);
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM raw_record").get() as { n: number }).n;
    expect(count()).toBe(2);

    const moved = importOpencode(db, { sourcePath: secondPath });
    expect(moved.rawInserted).toBe(0);
    expect(count()).toBe(2);
    expect((db.prepare("SELECT COUNT(*) AS n FROM trace").get() as { n: number }).n).toBe(1);

    const separate = importOpencode(db, { sourcePath: secondPath, sourceKey: "other" });
    expect(separate.rawInserted).toBe(2);
    expect(count()).toBe(4);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("ingest only captures sessions changed since the watermark", () => {
  const home = mkdtempSync("/tmp/opencode/brain-ingest-");
  const sourcePath = join(home, "source.db");
  const source = new Database(sourcePath);
  source.exec(`CREATE TABLE session_v2 (id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session_v2 VALUES ('s1', 100, 100);
    INSERT INTO session_message VALUES ('u1', 's1', 'user', 0, 100, 100, '{"text":"first"}');`);
  const db = openBrain(join(home, "brain"));
  try {
    const initial = importOpencode(db, { sourcePath });
    expect(initial.sessions).toBe(1);
    expect(initial.watermark).toBe(100);
    expect((db.prepare("SELECT COUNT(*) AS n FROM trace").get() as { n: number }).n).toBe(1);

    const quiet = ingestOpencode(db, { sourcePath });
    expect(quiet.watermarkBefore).toBe(100);
    expect(quiet.watermarkAfter).toBe(100);
    expect(quiet.rawInserted).toBe(0);

    source.exec(`INSERT INTO session_v2 VALUES ('s2', 200, 200);
      INSERT INTO session_message VALUES ('u2', 's2', 'user', 0, 200, 200, '{"text":"second"}');
      UPDATE session_v2 SET time_updated = 300 WHERE id = 's1';`);
    const next = ingestOpencode(db, { sourcePath });
    expect(next.sessions).toBe(2);
    expect(next.watermarkBefore).toBe(100);
    expect(next.watermarkAfter).toBe(300);
    expect(next.rawInserted).toBe(3);
    expect((db.prepare("SELECT COUNT(*) AS n FROM trace").get() as { n: number }).n).toBe(2);

    const repeated = ingestOpencode(db, { sourcePath });
    expect(repeated.sessions).toBe(0);
    expect(repeated.rawInserted).toBe(0);
    expect(repeated.watermarkAfter).toBe(300);
    expect((db.prepare("SELECT COUNT(*) AS n FROM trace").get() as { n: number }).n).toBe(2);
  } finally {
    source.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
