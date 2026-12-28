import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backup, openBrain } from "./db.js";
import { migrations, SCHEMA_VERSION } from "./schema.js";
import { searchTraces, stats, upsertTrace } from "./trace.js";
import { importOpencode } from "./import/opencode.js";
import { vectorRevision } from "./vector-index.js";

test("v8 readers use conservative invalidation until a backed-up v9 migration", () => {
  const home = mkdtempSync("/tmp/opencode/brain-v9-");
  try {
    const original = new Database(join(home, "index.db"));
    for (const migration of migrations.slice(0, 8)) migration.up(original);
    original.exec("PRAGMA user_version=8");
    const reader = openBrain(home, { readonly: true });
    const before = vectorRevision(reader, "all", -1);
    original.exec("INSERT INTO schema_meta VALUES ('test', '1')");
    expect(vectorRevision(reader, "all", -1)).not.toBe(before);
    reader.close();
    original.close();
    const writer = openBrain(home);
    try {
      const after = vectorRevision(writer, "all", -1);
      writer.exec("UPDATE schema_meta SET value='2' WHERE key='test'");
      expect(vectorRevision(writer, "all", -1)).toBe(after);
    } finally {
      writer.close();
    }
    expect(readdirSync(home).some(name => /^index\.db\.v8-\d+\.bak$/.test(name))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("v8 backs up v7 and indexes reverse edges without migrating read-only clients", () => {
  const home = mkdtempSync("/tmp/opencode/brain-v8-");
  try {
    const original = new Database(join(home, "index.db"));
    for (const migration of migrations.slice(0, 7)) migration.up(original);
    original.exec("PRAGMA user_version = 7");
    original.close();
    const reader = openBrain(home, { readonly: true });
    expect(reader.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
    reader.close();
    const db = openBrain(home);
    try {
      for (const [table, column] of [["engram", "object_id"], ["engram", "superseded_by"], ["thread_link", "target_id"],
        ["core_link", "target"], ["entity_link", "right_id"]]) {
        const plan = db.query(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE ${column}=?`).get("x");
        expect((plan as { detail: string }).detail).toContain("SEARCH");
      }
    } finally {
      db.close();
    }
    expect(readdirSync(home).some(name => /^index\.db\.v7-\d+\.bak$/.test(name))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("upgrading v6 backs up the database and indexes object references", () => {
  const home = mkdtempSync("/tmp/opencode/brain-v7-");
  try {
    const original = new Database(join(home, "index.db"));
    for (const migration of migrations.slice(0, 6)) migration.up(original);
    original.exec("PRAGMA user_version = 6");
    original.close();
    const db = openBrain(home);
    expect(db.query("SELECT name FROM sqlite_master WHERE name='engram_object'").get())
      .toEqual({ name: "engram_object" });
    db.close();
    expect(readdirSync(home).some(name => /^index\.db\.v6-\d+\.bak$/.test(name))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("read-only v2 supports stats, search, and dry-run without migration", () => {
  const home = mkdtempSync("/tmp/opencode/brain-db-test-");
  const path = join(home, "index.db");
  const original = new Database(path);
  migrations[0].up(original);
  migrations[1].up(original);
  original.exec("PRAGMA user_version = 2");
  original.exec("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test')");
  upsertTrace(original, { sourceId: "src", sessionId: "s", externalId: "u", userText: "findable", startedAt: 1 });
  original.close();
  const sourcePath = join(home, "source.db");
  const source = new Database(sourcePath);
  source.exec(`CREATE TABLE session (id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1);
    INSERT INTO message VALUES ('u', 's', 1, '{"role":"user"}');`);
  source.close();
  try {
    const check = openBrain(home, { readonly: true });
    expect(stats(check, 0, "2").traces).toBe(1);
    expect(searchTraces(check, "findable")).toHaveLength(1);
    expect(importOpencode(check, { sourcePath, dryRun: true }).rawSeen).toBe(2);
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    backup(check, join(home, "backup.db"));
    check.close();
    const restored = new Database(join(home, "backup.db"), { readonly: true });
    expect(restored.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    restored.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("read-only open refuses schemas newer than this build", () => {
  const home = mkdtempSync("/tmp/opencode/brain-newer-test-");
  const db = new Database(join(home, "index.db"));
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  db.close();
  try {
    expect(() => openBrain(home, { readonly: true })).toThrow("newer than this build");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("writable open backs up an existing database before migration", () => {
  const home = mkdtempSync("/tmp/opencode/brain-migration-test-");
  const original = new Database(join(home, "index.db"));
  original.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('preserved')");
  original.close();
  try {
    const db = openBrain(home);
    db.close();
    const file = readdirSync(home).find((name) => name.startsWith("index.db.v0-") && name.endsWith(".bak"));
    expect(file).toBeDefined();
    const snapshot = new Database(join(home, file!), { readonly: true });
    expect(snapshot.query("SELECT value FROM marker").get()).toEqual({ value: "preserved" });
    expect(snapshot.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    snapshot.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("v5 adds source identity and sync state while deduping archived rows", () => {
  const home = mkdtempSync("/tmp/opencode/brain-v5-test-");
  const db = new Database(join(home, "index.db"));
  for (const migration of migrations.slice(0, 4)) migration.up(db);
  db.exec("PRAGMA user_version = 4");
  const insert = db.prepare(
    "INSERT INTO raw_record (source_path, table_name, record_key, content_hash, row_json, captured_at) VALUES (?, 'part', '[\"a\"]', 'h', '{}', 1)",
  );
  insert.run("/one.db");
  insert.run("/two.db");
  db.close();
  try {
    const upgraded = openBrain(home);
    expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(upgraded.query("SELECT COUNT(*) AS n FROM raw_record").get()).toEqual({ n: 1 });
    expect(upgraded.query("SELECT source_key FROM raw_record").get()).toEqual({ source_key: "opencode" });
    expect(
      upgraded.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'").get(),
    ).toBeTruthy();
    const failed = (() => {
      try {
        upgraded
          .prepare(
            "INSERT INTO raw_record (source_path, source_key, table_name, record_key, content_hash, row_json, captured_at) VALUES ('/three.db', 'opencode', 'part', '[\"a\"]', 'h', '{}', 1)",
          )
          .run();
        return false;
      } catch {
        return true;
      }
    })();
    expect(failed).toBe(true);
    upgraded.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
