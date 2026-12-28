import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import { migrations, SCHEMA_VERSION } from "./schema.js";
import { upsertTrace } from "./trace.js";
import {
  addCoreEntry,
  addCoreLink,
  addEngram,
  attachEngramThread,
  findEngram,
  getEngram,
  listCoreEntries,
  listEngrams,
  setEngramStatus,
} from "./memory.js";
import { vaultDrift } from "./reindex.js";
import { initVault, openVault } from "./vault.js";
import {
  createThread,
  findThread,
  linkThread,
  listThreads,
  slugify,
  threadContext,
  updateThread,
} from "./threads.js";
import { createDecision, listDecisions, reverseDecision } from "./decisions.js";
import { buildBriefing } from "./briefing.js";
import { searchMemory } from "./search.js";

function scratch() {
  const home = mkdtempSync("/tmp/opencode/brain-memory-test-");
  const db = openBrain(home);
  return {
    home,
    db,
    close() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function seedSource(db: ReturnType<typeof openBrain>, id = "src_manual", kind = "manual"): string {
  db.prepare(
    "INSERT INTO source (id, kind, host, external_id, started_at, imported_at) VALUES (?, ?, 'test', 'test', 1, 1)",
  ).run(id, kind);
  return id;
}

test("engrams are idempotent, evidence-bearing, and searchable", () => {
  const ctx = scratch();
  try {
    const first = addEngram(ctx.db, { claim: "  Imran prefers local-first storage ", kind: "preference" });
    expect(first.created).toBe(true);
    expect(first.evidence).toHaveLength(1);

    const again = addEngram(ctx.db, { claim: "Imran prefers local-first storage", kind: "preference" });
    expect(again.created).toBe(false);
    expect(again.id).toBe(first.id);

    const differentKind = addEngram(ctx.db, { claim: "Imran prefers local-first storage", kind: "fact" });
    expect(differentKind.id).not.toBe(first.id);

    const source = seedSource(ctx.db);
    const trace = upsertTrace(ctx.db, {
      sourceId: source,
      sessionId: "s",
      externalId: "u1",
      userText: "I keep everything local",
      assistantText: "noted",
      startedAt: 10,
    });
    const withTrace = addEngram(ctx.db, {
      claim: "Imran prefers local-first storage",
      kind: "preference",
      evidence: [trace],
    });
    expect(withTrace.created).toBe(false);
    const loaded = getEngram(ctx.db, first.id);
    expect(loaded?.evidence).toContain(trace);
    expect(loaded?.evidence).toHaveLength(2);

    expect(() => addEngram(ctx.db, { claim: "x", evidence: ["trc_missing"] })).toThrow("unknown trace");

    const hits = ctx.db
      .prepare("SELECT rowid FROM engram_fts WHERE engram_fts MATCH 'local'")
      .all() as Array<{ rowid: number }>;
    expect(hits.length).toBeGreaterThanOrEqual(1);

    expect(listEngrams(ctx.db, { status: "active" }).length).toBe(2);
    expect(listEngrams(ctx.db, { status: "active", threadId: null }).length).toBe(2);

    const engramHits = searchMemory(ctx.db, "local-first", { kind: "engram" });
    expect(engramHits.length).toBe(2);
    expect(engramHits.every((hit) => hit.type === "engram")).toBe(true);
    const traceHits = searchMemory(ctx.db, "local-first", { kind: "trace" });
    expect(traceHits.every((hit) => hit.type === "trace")).toBe(true);
    const allHits = searchMemory(ctx.db, "local-first", { kind: "all" });
    expect(allHits.some((hit) => hit.type === "engram")).toBe(true);
    expect(allHits.some((hit) => hit.type === "trace")).toBe(true);
  } finally {
    ctx.close();
  }
});

test("threads create, update, link, and traverse dependencies without cycles", () => {
  const ctx = scratch();
  try {
    expect(slugify("  Local First  Memory!! ")).toBe("local-first-memory");

    const a = createThread(ctx.db, { title: "Alpha", goal: "base" }).thread;
    const b = createThread(ctx.db, { title: "Beta", nextAction: "depend on alpha" }).thread;
    const c = createThread(ctx.db, { title: "Gamma" }).thread;
    expect(createThread(ctx.db, { title: "Alpha" }).created).toBe(false);
    expect(() => createThread(ctx.db, { title: "Other title", slug: "alpha" })).toThrow("already exists");

    linkThread(ctx.db, b.slug, "depends_on", a.id);
    linkThread(ctx.db, c.slug, "depends_on", b.id);
    linkThread(ctx.db, a.slug, "depends_on", c.id);

    const context = threadContext(ctx.db, c.slug, 5);
    expect(context.thread.id).toBe(c.id);
    expect(context.dependencies.map((entry) => entry.thread.id)).toEqual([b.id]);
    expect(context.dependencies[0].dependencies.map((entry) => entry.thread.id)).toEqual([a.id]);
    expect(context.dependencies[0].dependencies[0].dependencies).toEqual([]);

    expect(() => linkThread(ctx.db, b.slug, "depends_on", "eng_missing")).toThrow("unknown engram");
    expect(() => linkThread(ctx.db, b.slug, "nonsense", a.id)).toThrow("invalid thread relation");

    const updated = updateThread(ctx.db, b.slug, {
      status: "blocked",
      statusReason: "waiting on alpha",
      nextAction: "review",
    });
    expect(updated.status).toBe("blocked");
    expect(updated.status_reason).toBe("waiting on alpha");
    expect(updated.next_action).toBe("review");
    expect(updated.closed_at).toBeNull();

    const closed = updateThread(ctx.db, b.slug, { status: "completed", outcome: "done" });
    expect(closed.closed_at).not.toBeNull();
    expect(findThread(ctx.db, b.id)?.status).toBe("completed");
    expect(listThreads(ctx.db, { status: "completed" }).map((entry) => entry.slug)).toEqual([b.slug]);
    expect(listThreads(ctx.db, { status: "all" })).toHaveLength(3);
    expect(() => updateThread(ctx.db, "missing", { status: "active" })).toThrow("unknown thread");
  } finally {
    ctx.close();
  }
});

test("decisions reuse engrams, list by thread, and reverse with replacement", () => {
  const ctx = scratch();
  try {
    const thread = createThread(ctx.db, { title: "Decisions" }).thread;
    const first = createDecision(ctx.db, {
      statement: "Keep trace in SQLite",
      threadId: thread.id,
      rationale: "lossless restore",
      alternatives: ["vault only"],
    });
    expect(first.created).toBe(true);
    expect(first.decision.thread_id).toBe(thread.id);
    expect(JSON.parse(first.decision.alternatives!)).toEqual(["vault only"]);

    const repeat = createDecision(ctx.db, { statement: "Keep trace in SQLite", threadId: thread.id });
    expect(repeat.created).toBe(false);
    expect(repeat.decision.id).toBe(first.decision.id);

    expect(listDecisions(ctx.db, { threadId: thread.id })).toHaveLength(1);

    const replacement = createDecision(ctx.db, {
      statement: "Move curated layer to the vault",
      threadId: thread.id,
    });
    const superseded = reverseDecision(ctx.db, first.decision.id, replacement.decision.id);
    expect(superseded.status).toBe("superseded");
    expect(superseded.superseded_by).toBe(replacement.decision.id);
    expect(getEngram(ctx.db, first.decision.engram_id)?.status).toBe("superseded");
    expect(listDecisions(ctx.db, { threadId: thread.id, status: "active" })).toHaveLength(1);

    const retracted = reverseDecision(ctx.db, replacement.decision.id);
    expect(retracted.status).toBe("reversed");
    expect(getEngram(ctx.db, replacement.decision.engram_id)?.status).toBe("retracted");
    expect(() => reverseDecision(ctx.db, "dec_missing")).toThrow("unknown decision");
    expect(() => reverseDecision(ctx.db, "dec_missing", first.decision.id)).toThrow("unknown decision");
  } finally {
    ctx.close();
  }
});

test("briefing follows dependency links and separates decisions from engrams", () => {
  const ctx = scratch();
  try {
    const base = createThread(ctx.db, { title: "Base", goal: "foundation" }).thread;
    const focus = createThread(ctx.db, { title: "Focus", goal: "ship", nextAction: "write tests" }).thread;
    linkThread(ctx.db, focus.slug, "depends_on", base.id);

    const baseEngram = addEngram(ctx.db, { claim: "Base fact", threadId: base.id });
    const decision = createDecision(ctx.db, { statement: "Use SQLite", threadId: focus.id, rationale: "durable" });
    addCoreEntry(ctx.db, { section: "identity", content: "builder", label: "Imran", pinned: true });

    const source = seedSource(ctx.db);
    upsertTrace(ctx.db, {
      sourceId: source,
      sessionId: "s",
      externalId: "conversation",
      userText: "what next?",
      assistantText: "tests",
      startedAt: 1234,
    });

    const brief = buildBriefing(ctx.db, { threadRef: focus.slug });
    expect(brief.focus?.slug).toBe("focus");
    expect(brief.threads.map((thread) => thread.slug).sort()).toEqual(["base", "focus"]);
    const baseView = brief.threads.find((thread) => thread.slug === "base");
    expect(baseView?.dependencyOf).toBe("focus");
    expect(brief.decisions).toHaveLength(1);
    expect(brief.engrams.map((engram) => engram.id)).toEqual([baseEngram.id]);
    expect(brief.engrams[0].dependencyOf).toBe("focus");
    expect(brief.engrams[0].evidence).toBe(1);
    expect(brief.core).toHaveLength(1);
    expect(brief.core[0]).toMatchObject({ section: "identity", label: "Imran", pinned: true });
    expect(brief.freshness.lastTraceAt).toBe(1234);
    expect(brief.recent[0].snippet).toBe("what next?");

    const all = buildBriefing(ctx.db, {});
    expect(all.focus).toBeNull();
    expect(all.engrams.map((engram) => engram.id)).toEqual([baseEngram.id]);
    expect(all.decisions.map((entry) => entry.id)).toEqual([decision.decision.id]);

    ctx.db.run("UPDATE engram SET valid_to=1 WHERE id=?", [baseEngram.id]);
    expect(buildBriefing(ctx.db, { threadRef: focus.slug }).engrams).toEqual([]);
    ctx.db.run("UPDATE engram SET valid_to=NULL, valid_from=? WHERE id=?", [Date.now() + 60000, baseEngram.id]);
    expect(buildBriefing(ctx.db).engrams).toEqual([]);

    expect(() => buildBriefing(ctx.db, { threadRef: "missing" })).toThrow("unknown thread");
  } finally {
    ctx.close();
  }
});

test("CLI exposes manual memory commands and a dependency briefing", () => {
  const home = mkdtempSync("/tmp/opencode/brain-memory-cli-");
  const cli = join(import.meta.dir, "../../cli/src/main.ts");
  const run = (...args: string[]) => {
    const result = Bun.spawnSync({
      cmd: [process.execPath, cli, ...args],
      env: { ...process.env, BRAIN_HOME: home, BRAIN_VECTORS: "off" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  try {
    expect(run("init")).toContain(`v${SCHEMA_VERSION}`);

    const base = JSON.parse(run("thread", "new", "Base thread", "--goal", "foundation", "--json"));
    const engram = JSON.parse(run("add", "Manual claim", "--kind", "fact", "--thread", "base-thread", "--json"));
    expect(engram.created).toBe(true);

    const focus = JSON.parse(
      run("thread", "new", "Focus thread", "--goal", "ship", "--next", "write tests", "--json"),
    );
    expect(focus.thread.slug).toBe("focus-thread");
    run("thread", "link", "focus-thread", "depends_on", base.thread.id);
    run("thread", "set", "focus-thread", "--status", "blocked", "--reason", "needs base");

    const decision = JSON.parse(
      run(
        "decision",
        "add",
        "Ship the manual core",
        "--thread",
        "focus-thread",
        "--rationale",
        "prove the loop",
        "--alternative",
        "plugin first",
        "--json",
      ),
    );
    expect(decision.created).toBe(true);

    run("core", "add", "Imran builds agent memory", "--section", "identity", "--label", "Imran", "--pinned");
    expect(run("core")).toContain("Imran builds agent memory");

    const brief = JSON.parse(run("brief", "--thread", "focus-thread", "--json"));
    expect(brief.focus.slug).toBe("focus-thread");
    expect(brief.threads.map((thread: { slug: string }) => thread.slug).sort()).toEqual([
      "base-thread",
      "focus-thread",
    ]);
    const baseView = brief.threads.find((thread: { slug: string }) => thread.slug === "base-thread");
    expect(baseView.dependencyOf).toBe("focus-thread");
    expect(brief.decisions).toHaveLength(1);
    expect(brief.engrams.map((entry: { id: string }) => entry.id)).toEqual([engram.id]);
    expect(brief.core[0]).toMatchObject({ section: "identity", label: "Imran", pinned: true });

    const listed = JSON.parse(run("decision", "list", "--thread", "focus-thread", "--json"));
    expect(listed).toHaveLength(1);
    expect(JSON.parse(run("stats", "--json")).schemaVersion).toBe(String(SCHEMA_VERSION));

    expect(existsSync(join(home, "vault", "threads", "focus-thread.md"))).toBe(true);
    expect(existsSync(join(home, "vault", "threads", "base-thread.md"))).toBe(true);
    expect(existsSync(join(home, "vault", "core", "identity"))).toBe(true);
    const reindex = run("reindex");
    expect(reindex).toContain("engrams     2");
    expect(reindex).toContain("decisions   1");
    expect(reindex).toContain("trace       untouched");
    const after = JSON.parse(run("brief", "--thread", "focus-thread", "--json"));
    expect(after.threads).toHaveLength(2);
    expect(after.engrams.map((entry: { id: string }) => entry.id)).toEqual([engram.id]);

    const search = JSON.parse(run("search", "Manual claim", "--kind", "engram", "--json"));
    expect(search).toHaveLength(1);
    expect(search[0].type).toBe("engram");
    const read = run("read", engram.id);
    expect(read).toContain("Manual claim");
    expect(read).toContain("evidence");
    const context = run("context", "--thread", "focus-thread", "--budget", "2000");
    expect(context).toContain("## Decisions");
    expect(context).toContain("Ship the manual core");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("v6 adds the knowledge schema without touching traces", () => {
  const home = mkdtempSync("/tmp/opencode/brain-v6-test-");
  const original = new Database(join(home, "index.db"));
  try {
    for (const migration of migrations.slice(0, 5)) migration.up(original);
    original.exec("PRAGMA user_version = 5");
    original.exec("INSERT INTO source (id, kind, host, started_at, imported_at) VALUES ('src', 'test', 'test', 1, 1)");
    upsertTrace(original, {
      sourceId: "src",
      sessionId: "s",
      externalId: "u",
      userText: "survives migration",
      startedAt: 7,
      kind: "conversation",
    });
    original.close();

    const db = openBrain(home);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    expect(db.query("SELECT COUNT(*) AS n FROM trace").get()).toEqual({ n: 1 });
    for (const table of [
      "entity",
      "entity_alias",
      "entity_mention",
      "thread",
      "engram",
      "engram_evidence",
      "core_entry",
      "core_link",
      "thread_link",
      "artifact",
      "decision",
      "question",
      "job",
      "model_call",
      "extraction_run",
      "consolidation_run",
      "retrieval_log",
    ]) {
      expect(
        db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      ).toBeTruthy();
    }
    const engram = addEngram(db, { claim: "Migrated claim" });
    expect(getEngram(db, engram.id)?.evidence).toHaveLength(1);
    addCoreEntry(db, { section: "identity", content: "core" });
    expect(listCoreEntries(db)).toHaveLength(1);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI promotes an engram into core with an evidence link", () => {
  const home = mkdtempSync("/tmp/opencode/brain-core-promote-");
  const cli = join(import.meta.dir, "../../cli/src/main.ts");
  const run = (...args: string[]) => {
    const result = Bun.spawnSync({
      cmd: [process.execPath, cli, ...args],
      env: { ...process.env, BRAIN_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  try {
    run("init");
    const engram = JSON.parse(
      run("add", "User's name is Imran", "--kind", "fact", "--confidence", "0.9", "--json"),
    );
    const promoted = JSON.parse(
      run("core", "promote", engram.id.slice(0, 8), "--section", "identity", "--label", "name", "--pinned", "--json"),
    );
    expect(promoted.created).toBe(true);
    expect(promoted.engram).toBe(engram.id);

    const entries = JSON.parse(run("core", "--json"));
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe("User's name is Imran");
    expect(entries[0].section).toBe("identity");
    expect(entries[0].pinned).toBe(1);

    const drift = JSON.parse(run("reindex", "--check", "--json"));
    expect(drift.inSync).toBe(true);

    const again = JSON.parse(
      run("core", "promote", engram.id, "--section", "identity", "--label", "name", "--pinned", "--json"),
    );
    expect(again.created).toBe(false);
    expect(again.id).toBe(promoted.id);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("retracting an engram is vault-first, reversible, and drift-free", () => {
  const home = mkdtempSync("/tmp/opencode/brain-retract-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const first = addEngram(db, { claim: "User lives in Lagos", predicate: "lives_in", objectText: "Lagos" }, vault);
    const second = addEngram(db, { claim: "User lives in Abuja", predicate: "lives_in", objectText: "Abuja" }, vault);

    expect(findEngram(db, first.id.slice(0, 8))?.id).toBe(first.id);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const superseded = setEngramStatus(db, first.id, "superseded", vault, second.id);
    expect(superseded.status).toBe("superseded");
    expect(superseded.superseded_by).toBe(second.id);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const retracted = setEngramStatus(db, second.id, "retracted", vault);
    expect(retracted.status).toBe("retracted");
    expect(retracted.superseded_by).toBeNull();
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const restored = setEngramStatus(db, first.id, "active", vault);
    expect(restored.status).toBe("active");
    expect(restored.superseded_by).toBeNull();
    expect(vaultDrift(db, vault).inSync).toBe(true);

    expect(listEngrams(db, { status: "retracted" }).map((row) => row.id)).toEqual([second.id]);
    expect(() => setEngramStatus(db, "eng_missing", "retracted", vault)).toThrow("unknown engram");
    expect(() => setEngramStatus(db, first.id, "superseded", vault, first.id)).toThrow("cannot supersede itself");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("re-adding a known claim keeps vault and index updated_at aligned", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-readd-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const first = addEngram(db, { claim: "User uses Bun", predicate: "uses", objectText: "Bun" }, vault);
    await Bun.sleep(2);
    const second = addEngram(db, { claim: "User uses Bun", predicate: "uses", objectText: "Bun" }, vault);
    expect(second.created).toBe(false);
    expect(second.id).toBe(first.id);
    const row = getEngram(db, first.id)!;
    expect(row.updated_at).toBeGreaterThan(row.created_at);
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("adopting an existing engram into a thread updates the vault and context", () => {
  const home = mkdtempSync("/tmp/opencode/brain-adopt-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const thread = createThread(db, { title: "PayProof", slug: "payproof" }, vault).thread;
    const engram = addEngram(db, { claim: "User is building PayProof", predicate: "building", objectText: "PayProof" }, vault);

    const result = attachEngramThread(db, engram.id.slice(0, 8), thread.id, vault);
    expect(result.changed).toBe(true);
    expect(result.previous).toBeNull();
    expect(getEngram(db, engram.id)?.thread_id).toBe(thread.id);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const context = threadContext(db, thread.id);
    expect(context.engrams.map((row) => row.id)).toContain(engram.id);

    const again = attachEngramThread(db, engram.id, thread.id, vault);
    expect(again.changed).toBe(false);
    expect(() => attachEngramThread(db, "eng_missing", thread.id, vault)).toThrow("unknown engram");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});


test("briefing does not repeat core, core-evidence, or decision engrams", () => {
  const home = mkdtempSync("/tmp/opencode/brain-brief-dedupe-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const coreEngram = addEngram(db, { claim: "User's name is Imran", kind: "fact", predicate: "name" }, vault);
    const core = addCoreEntry(db, { section: "identity", content: "User's name is Imran", label: "name" }, vault);
    addCoreLink(db, core.id, "evidence", coreEngram.id, Date.now(), vault);
    const decision = createDecision(db, { statement: "Ship the manual core" }, vault);
    const other = addEngram(db, { claim: "User owns an ESP board", kind: "fact", predicate: "owns" }, vault);

    const brief = buildBriefing(db);
    expect(brief.engrams.map((engram) => engram.id)).toEqual([other.id]);
    expect(brief.engrams.map((engram) => engram.id)).not.toContain(decision.decision.engram_id);
    expect(brief.core.map((entry) => entry.content)).toEqual(["User's name is Imran"]);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI core add links explicit evidence and survives reindex", () => {
  const home = mkdtempSync("/tmp/opencode/brain-core-evidence-");
  const cli = join(import.meta.dir, "../../cli/src/main.ts");
  const run = (...args: string[]) => {
    const result = Bun.spawnSync({
      cmd: [process.execPath, cli, ...args],
      env: { ...process.env, BRAIN_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  try {
    run("init");
    const engram = JSON.parse(run("add", "User's name is Imran", "--kind", "fact", "--json"));
    const core = JSON.parse(
      run("core", "add", "User's name is Imran", "--section", "identity", "--evidence", engram.id, "--json"),
    );
    expect(core.evidence).toEqual([engram.id]);
    run("reindex");
    const db = openBrain(home);
    const links = db.prepare("SELECT kind, target FROM core_link WHERE core_id = ?").all(core.id);
    expect(links).toEqual([{ kind: "evidence", target: engram.id }]);
    expect(vaultDrift(db, openVault(home)).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
