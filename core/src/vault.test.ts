import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openBrain } from "./db.js";
import { initVault, listMarkdown, openVault, readMarkdown, writeMarkdown } from "./vault.js";
import { addCoreEntry, addCoreLink, addEngram } from "./memory.js";
import { createThread, findThread, linkThread } from "./threads.js";
import { createDecision } from "./decisions.js";
import { reindexFromVault, vaultDrift } from "./reindex.js";

function curatedDigest(db: ReturnType<typeof openBrain>): string {
  const tables: Array<[string, string, string]> = [
    ["thread", "*", "id"],
    ["thread_link", "thread_id,relation,target_kind,target_id", "thread_id,relation,target_id"],
    ["engram", "*", "id"],
    ["engram_evidence", "engram_id,trace_id,relation", "engram_id,trace_id"],
    ["decision", "*", "id"],
    ["core_entry", "*", "id"],
    ["core_link", "core_id,kind,target", "core_id,kind,target"],
  ];
  const out: Record<string, unknown> = {};
  for (const [table, columns, order] of tables) {
    out[table] = db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${order}`).all();
  }
  out.fts = db.prepare("SELECT COUNT(*) AS n FROM engram_fts").get();
  return JSON.stringify(out);
}

function seed(home: string) {
  const db = openBrain(home);
  const vault = openVault(home);
  const alpha = createThread(db, { title: "Alpha", goal: "base" }, vault).thread;
  const beta = createThread(db, { title: "Beta", nextAction: "ship" }, vault).thread;
  linkThread(db, beta.slug, "depends_on", alpha.id, vault);
  const engram = addEngram(db, { claim: "Alpha is the base", threadId: alpha.id }, vault);
  const decision = createDecision(
    db,
    { statement: "Build on alpha", threadId: beta.id, rationale: "durable", alternatives: ["beta first"] },
    vault,
  );
  const core = addCoreEntry(db, { section: "identity", content: "builder", label: "Imran", pinned: true }, vault);
  addCoreLink(db, core.id, "about", engram.id, 123, vault);
  db.close();
  return { alpha, beta, engram, decision, core };
}

test("vault writes and parses frontmatter safely", () => {
  const home = mkdtempSync("/tmp/opencode/brain-vault-format-");
  try {
    const init = initVault(home);
    expect(init.git).toBe(true);
    expect(existsSync(join(home, "vault", ".git"))).toBe(true);
    expect(existsSync(join(home, "vault", "threads"))).toBe(true);

    const vault = openVault(home);
    writeMarkdown(
      vault,
      "threads/quoted.md",
      [
        ["id", "thr_1"],
        ["title", "It's a 'quoted' title"],
        ["count", 42],
        ["ratio", 0.5],
        ["flag", true],
        ["missing", null],
        ["items", ["a", "b, c", "d"]],
      ],
      "body line",
    );
    const parsed = readMarkdown(vault, "threads/quoted.md");
    expect(parsed.fields).toEqual({
      id: "thr_1",
      title: "It's a 'quoted' title",
      count: 42,
      ratio: 0.5,
      flag: true,
      missing: null,
      items: ["a", "b, c", "d"],
    });
    expect(parsed.body).toBe("body line\n");
    const leftovers = readdirSync(join(home, "vault", "threads")).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("curated writes reach the vault and reindex reproduces them", () => {
  const home = mkdtempSync("/tmp/opencode/brain-vault-reindex-");
  try {
    const seeded = seed(home);
    const vault = openVault(home);
    const paths = [
      `threads/${seeded.alpha.slug}.md`,
      `threads/${seeded.beta.slug}.md`,
      `decisions/${seeded.decision.decision.id}.md`,
      `core/identity/${seeded.core.id}.md`,
    ];
    const missing = paths.filter((path) => !existsSync(join(vault.root, path)));
    expect(missing).toEqual([]);
    expect(listMarkdown(vault, "engrams").filter((path) => path.endsWith(`${seeded.engram.id}.md`))).toHaveLength(1);
    const threadDoc = readMarkdown(vault, `threads/${seeded.beta.slug}.md`);
    expect(threadDoc.fields.links).toEqual([`depends_on:thread:${seeded.alpha.id}`]);

    const db = openBrain(home);
    const before = curatedDigest(db);
    const report = reindexFromVault(db, vault);
    expect(report).toMatchObject({
      threads: 2,
      engrams: 2,
      decisions: 1,
      core: 1,
      threadLinks: 1,
      coreLinks: 1,
    });
    expect(curatedDigest(db)).toBe(before);
    expect(db.query("SELECT COUNT(*) AS n FROM engram_fts").get()).toEqual({ n: 2 });
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("vault edits win over the index on reindex", () => {
  const home = mkdtempSync("/tmp/opencode/brain-vault-edit-");
  try {
    const seeded = seed(home);
    const vault = openVault(home);
    const path = join(vault.root, `threads/${seeded.alpha.slug}.md`);
    const content = readFileSync(path, "utf8").replace("title: 'Alpha'", "title: 'Alpha edited'");
    writeFileSync(path, content);

    const db = openBrain(home);
    reindexFromVault(db, vault);
    expect(findThread(db, seeded.alpha.slug)?.title).toBe("Alpha edited");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reindex refuses an empty vault over indexed data unless forced", () => {
  const home = mkdtempSync("/tmp/opencode/brain-vault-empty-");
  try {
    const db = openBrain(home);
    createThread(db, { title: "Index only" });
    db.close();
    initVault(home);
    const vault = openVault(home);
    const reopened = openBrain(home);
    expect(() => reindexFromVault(reopened, vault)).toThrow("refusing to erase");
    expect(reopened.query("SELECT COUNT(*) AS n FROM thread").get()).toEqual({ n: 1 });
    reindexFromVault(reopened, vault, { force: true });
    expect(reopened.query("SELECT COUNT(*) AS n FROM thread").get()).toEqual({ n: 0 });
    reopened.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reindex refuses evidence that points at a missing trace", () => {
  const home = mkdtempSync("/tmp/opencode/brain-vault-missing-");
  try {
    const seeded = seed(home);
    const vault = openVault(home);
    const writer = new Database(join(home, "index.db"));
    writer.exec("PRAGMA foreign_keys = OFF");
    for (const traceId of seeded.engram.evidence) writer.prepare("DELETE FROM trace WHERE id = ?").run(traceId);
    writer.close();

    const db = openBrain(home);
    const before = curatedDigest(db);
    expect(() => reindexFromVault(db, vault)).toThrow("missing trace");
    expect(curatedDigest(db)).toBe(before);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("drift reports an in-sync vault and catches each kind of divergence", () => {
  const home = mkdtempSync("/tmp/opencode/brain-vault-drift-");
  try {
    const seeded = seed(home);
    const vault = openVault(home);
    const db = openBrain(home);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const threadPath = join(vault.root, `threads/${seeded.alpha.slug}.md`);
    writeFileSync(threadPath, readFileSync(threadPath, "utf8").replace("title: 'Alpha'", "title: 'Alpha drifted'"));
    let drift = vaultDrift(db, vault);
    expect(drift.inSync).toBe(false);
    expect(drift.mismatched).toEqual([{ kind: "thread", id: seeded.alpha.id, fields: ["title"] }]);

    reindexFromVault(db, vault);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    db.prepare("DELETE FROM engram_evidence WHERE engram_id = ?").run(seeded.engram.id);
    drift = vaultDrift(db, vault);
    expect(drift.mismatched).toEqual([{ kind: "engram", id: seeded.engram.id, fields: ["evidence"] }]);

    db.prepare("DELETE FROM engram WHERE id = ?").run(seeded.engram.id);
    drift = vaultDrift(db, vault);
    expect(drift.missingInIndex).toContain(`engram:${seeded.engram.id}`);

    db.prepare(
      "INSERT INTO thread (id, slug, title, status, origin, confirmed, opened_at, last_touched_at) VALUES (?, ?, ?, 'active', 'user', 1, 1, 1)",
    ).run("thr_extra", "extra", "Index only");
    drift = vaultDrift(db, vault);
    expect(drift.missingInVault).toContain("thread:thr_extra");

    const writer = new Database(join(home, "index.db"));
    writer.exec("PRAGMA foreign_keys = OFF");
    writer.prepare("DELETE FROM trace WHERE id = ?").run(seeded.engram.evidence[0]);
    writer.close();
    drift = vaultDrift(db, vault);
    expect(drift.missingEvidence).toContain(`${seeded.engram.id} -> ${seeded.engram.evidence[0]}`);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
