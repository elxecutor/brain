#!/usr/bin/env bun
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  addCoreEntry,
  addCoreLink,
  acceptEntityCandidate,
  addEntityAlias,
  createEntity,
  generateEntityCandidates,
  listEntityCandidates,
  rejectEntityCandidate,
  entityAliases,
  entityEngrams,
  entityMentions,
  findEntity,
  linkEngramEntity,
  listEntities,
  mergeEntity,
  resolveEntity,
  scanEntityMentions,
  unmergeEntity,
  attachEngramThread,
  addEngram,
  backup,
  brainHome,
  buildBriefing,
  commitVault,
  consolidateDedupe,
  coreEntriesForEngram,
  syncCore,
  createDecision,
  createThread,
  dbPath,
  findDecision,
  findThread,
  findEngram,
  findCoreEntry,
  getEngram,
  extractLlm,
  extractRules,
  importOpencode,
  ingestOpencode,
  initVault,
  linkThread,
  listCoreEntries,
  listDecisions,
  listQuestions,
  answerQuestion,
  reviewQueue,
  dismissQuestion,
  resolveQuestion,
  listEngrams,
  listThreads,
  openBrain,
  openVault,
  reindexFromVault,
  reverseDecision,
  schemaVersion,
  searchMemory,
  hybridSearch,
  indexVectors,
  setCoreStatus,
  setEngramStatus,
  stats,
  threadContext,
  traceIntegrity,
  updateThread,
  vaultDrift,
  vaultPath,
  type ThreadRow,
} from "brain-core";

import { runMcp } from "./mcp.js";

const args = process.argv.slice(2);
const command = args[0] ?? "help";
const VALUE_FLAGS = new Set([
  "limit",
  "db",
  "home",
  "out",
  "attachments",
  "allow-root",
  "source-id",
  "kind",
  "thread",
  "subject",
  "predicate",
  "object",
  "confidence",
  "evidence",
  "section",
  "label",
  "goal",
  "slug",
  "next",
  "outcome",
  "status",
  "parent",
  "reason",
  "rationale",
  "alternative",
  "depth",
  "by",
  "title",
  "origin",
  "polarity",
  "trace",
  "message",
  "budget",
  "model",
  "batch",
  "ingest-every",
  "query",
  "min-confidence",
  "claim",
  "type",
  "summary",
  "alias",
  "as",
  "source",
  "min-score",
  "winner",
]);

function positionals(): string[] {
  const out: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && VALUE_FLAGS.has(arg.slice(2))) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function flag(name: string): string | undefined {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  if (hit.includes("=")) return hit.slice(hit.indexOf("=") + 1);
  const index = args.indexOf(hit);
  const next = args[index + 1];
  return next && !next.startsWith("--") ? next : "true";
}

function has(name: string): boolean {
  return args.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
}

function allowRoots(): string[] {
  const roots: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg !== "--allow-root" && !arg.startsWith("--allow-root=")) continue;
    const root = arg === "--allow-root" ? args[++i] : arg.slice("--allow-root=".length);
    if (!root || root.startsWith("--")) throw new Error("--allow-root requires a path");
    roots.push(root);
  }
  return roots;
}

function multi(name: string): string[] {
  const values: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    const exact = `--${name}`;
    if (arg !== exact && !arg.startsWith(`${exact}=`)) continue;
    const value = arg === exact ? args[++i] : arg.slice(exact.length + 1);
    if (!value || value.startsWith("--")) throw new Error(`--${name} requires a value`);
    values.push(value);
  }
  return values;
}

function num(name: string): number | undefined {
  const raw = flag(name);
  if (raw === undefined || raw === "true") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number`);
  return value;
}

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function when(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

function defaultSource(): string {
  return join(homedir(), ".local/share/opencode/opencode.db");
}

function readSourceKey(): string {
  const key = flag("source-id") ?? "opencode";
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(key)) {
    throw new Error(
      "invalid --source-id: use lowercase letters, digits, '.', '_' or '-' (max 64 chars)",
    );
  }
  return key;
}

function requireDatabase(): void {
  if (!existsSync(dbPath())) {
    console.error(`no database at ${dbPath()}; run "brain init" first`);
    process.exit(1);
  }
}

function openRead() {
  requireDatabase();
  return openBrain(brainHome(), { readonly: true });
}

function socketPath(): string {
  return join(brainHome(), "braind.sock");
}

async function daemonFetch(path: string, init: RequestInit = {}): Promise<Response | null> {
  try {
    return await fetch(`http://localhost${path}`, { ...init, unix: socketPath() } as RequestInit & {
      unix: string;
    });
  } catch {
    return null;
  }
}

async function daemonHealth(): Promise<Record<string, any> | null> {
  const response = await daemonFetch("/v1/health");
  if (!response || !response.ok) return null;
  try {
    return (await response.json()) as Record<string, any>;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cleanupDaemonFiles(): void {
  for (const name of ["braind.sock", "braind.pid", "braind.lock"]) {
    const path = join(brainHome(), name);
    if (!existsSync(path)) continue;
    try {
      unlinkSync(path);
    } catch {
      // Best effort.
    }
  }
}

function cmdInit(): void {
  const home = brainHome();
  const db = openBrain(home);
  db.close();
  const vault = initVault(home);
  const check = openRead();
  console.log(`brain home: ${home}`);
  console.log(`database:   ${dbPath(home)}`);
  console.log(`vault:      ${vaultPath(home)}${vault.created ? " (created)" : ""}`);
  console.log(`schema:     v${schemaVersion(check)}`);
  check.close();
}

function countsByKind(db: ReturnType<typeof openBrain>): Record<string, number> {
  const rows = db.prepare("SELECT kind, COUNT(*) AS c FROM trace GROUP BY kind").all() as Array<{
    kind: string;
    c: number;
  }>;
  return Object.fromEntries(rows.map((row) => [row.kind, row.c]));
}

function importPlugin(): void {
  const path = flag("db");
  if (!path) throw new Error("pass --db PATH to one trusted plugin shard");
  const dry = has("dry-run");
  if (!dry && existsSync(socketPath())) throw new Error("stop braind before importing plugin shards");
  const source = new Database(path, { readonly: true });
  try {
    const rows = source.query(`SELECT content, created_at FROM memories
      WHERE tier = 'neocortex' AND length(trim(content)) > 0`).all() as
      { content: string; created_at: number }[];
    let added = 0;
    if (!dry) {
      const vault = initVault(brainHome());
      const db = openBrain();
      try {
        for (const row of rows) {
          const result = addEngram(db, {
            claim: row.content, eventAt: row.created_at, origin: "plugin",
          }, vault);
          if (result.created) added++;
        }
      } finally {
        db.close();
      }
    }
    console.log(JSON.stringify({ eligible: rows.length, added, dryRun: dry }));
  } finally {
    source.close();
  }
}

async function cmdImport(ingest: boolean): Promise<void> {
  const source = flag("db") ?? defaultSource();
  if (!existsSync(source)) {
    console.error(`source not found: ${source}`);
    process.exit(1);
  }
  const limit = flag("limit") ? Number(flag("limit")) : undefined;
  const dryRun = has("dry-run");
  const includeLegacy = !has("no-legacy");
  const sourceKey = readSourceKey();

  const attachments = flag("attachments") ?? "safe";
  if (!["none", "safe", "all"].includes(attachments)) throw new Error("invalid attachments mode");
  const roots = allowRoots();

  let report: Record<string, any> | undefined;
  let addedConversations = 0;
  let addedTools = 0;
  let addedSystem = 0;
  let addedAttachments = 0;
  let addedTotal = 0;
  let viaDaemon = false;

  if (ingest && !dryRun) {
    const health = await daemonHealth();
    if (health) {
      const response = await daemonFetch("/v1/ingest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourcePath: source,
          sourceKey,
          includeLegacy,
          attachments,
          allowRoots: roots,
          limit,
        }),
      });
      if (!response || !response.ok) {
        throw new Error(`daemon ingest failed: ${response ? await response.text() : "no response"}`);
      }
      report = (await response.json()) as Record<string, any>;
      addedConversations = Number(report.addedConversations ?? 0);
      addedTools = Number(report.addedTools ?? 0);
      addedSystem = Number(report.addedSystem ?? 0);
      addedAttachments = Number(report.addedAttachments ?? 0);
      addedTotal = Number(report.addedTotal ?? 0);
      viaDaemon = true;
    }
  }

  if (!report) {
    const db = dryRun ? openRead() : openBrain();
    const before = countsByKind(db);
    const options = {
      sourcePath: source,
      sourceKey,
      limit,
      dryRun,
      includeLegacy,
      attachments: attachments as "none" | "safe" | "all",
      allowRoots: roots,
    };
    report = (ingest ? ingestOpencode(db, options) : importOpencode(db, options)) as unknown as Record<
      string,
      any
    >;
    const after = dryRun ? before : countsByKind(db);
    db.close();

    const added = (kind: string) => (after[kind] ?? 0) - (before[kind] ?? 0);
    addedConversations = added("conversation");
    addedTools = added("tool");
    addedSystem = added("system");
    addedAttachments = added("attachment");
    addedTotal = addedConversations + addedTools + addedSystem + addedAttachments;
  }

  const watermarkBefore = "watermarkBefore" in report ? report.watermarkBefore : undefined;
  const watermarkAfter = "watermarkAfter" in report ? report.watermarkAfter : report.watermark;

  if (has("json")) {
    console.log(
      JSON.stringify(
        {
          ...report,
          addedConversations,
          addedTools,
          addedSystem,
          addedAttachments,
          addedTotal,
          dryRun,
          viaDaemon,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`source      ${source} (read-only, key ${sourceKey})${viaDaemon ? " via daemon" : ""}`);
  console.log(`sessions    ${report.sessions}${report.since > 0 ? ` changed since ${when(report.since)}` : ""}`);
  console.log(`raw rows    ${report.rawSeen} seen, ${report.rawInserted} new versions, ${report.rawEncoded} encoded values`);
  if (report.attachments) {
    const a = report.attachments;
    console.log(`attachments ${a.embedded} embedded, ${a.stored} readable files, ${a.missing} missing, ${a.unsupported} unsupported, ${a.oversized} oversized, ${a.blocked} blocked`);
  }
  console.log(`turns       ${report.turns}`);
  console.log(`textless    ${report.textless}`);
  console.log(`tool calls  ${report.tools}`);
  console.log(`system      ${report.system}`);
  console.log(`orphans     ${report.orphans}`);
  console.log(`malformed   ${report.malformed}`);
  console.log(`conflicts   ${report.conflicts}`);
  console.log(`replays     ${report.replayConflicts} shorter conflicts`);
  console.log(`unknown     ${report.unknownRoles} non-user/assistant roles`);
  console.log(`skipped     ${report.skipped}`);
  console.log(`text        ${human(report.bytes)}`);
  console.log(`elapsed     ${(report.elapsedMs / 1000).toFixed(2)}s`);
  console.log(
    `sync        ${when(watermarkBefore ?? report.since)} → ${when(watermarkAfter)}${watermarkBefore === undefined ? " (watermark)" : ""}`,
  );
  if (!dryRun) {
    console.log(
      `new         ${addedTotal} traces: ${addedConversations} conversations, ${addedTools} tools, ${addedSystem} system, ${addedAttachments} attachments`,
    );
  } else {
    console.log("new         dry run, nothing written");
  }
}

function cmdStats(): void {
  const db = openRead();
  const size = statSync(dbPath()).size;
  const report = stats(db, size, schemaVersion(db));
  db.close();

  if (has("json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`schema      v${report.schemaVersion}`);
  console.log(`database    ${human(report.sizeBytes)}`);
  console.log(`sources     ${report.sources}`);
  console.log(`sessions    ${report.sessions}`);
  console.log(`traces      ${report.traces}`);
  console.log(`text        ${human(report.bytes)}`);
  console.log(`range       ${when(report.firstAt)} → ${when(report.lastAt)}`);
  console.log(`pending     ${report.pending} conversations awaiting extraction`);
  console.log(`truncated   ${report.truncated} traces clipped at the safety limit`);
  console.log("");
  console.log("by kind");
  for (const row of report.byKind) {
    console.log(`  ${row.kind.padEnd(14)} ${String(row.count).padStart(6)}  ${human(row.bytes)}`);
  }
}

async function cmdSearch(): Promise<void> {
  const query = positionals().join(" ").trim();
  if (!query) {
    console.error("usage: brain search <query> [--kind all|engram|trace] [--limit N]");
    process.exit(1);
  }
  const kind = flag("kind") ?? "all";
  if (!["all", "engram", "trace"].includes(kind)) {
    throw new Error("invalid --kind: use all, engram, or trace");
  }
  const limit = flag("limit") ? Number(flag("limit")) : 10;
  const db = openRead();
  const rows = await hybridSearch(db, query, { kind: kind as "all" | "engram" | "trace", limit });
  db.close();

  if (has("json")) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  if (rows.length === 0) {
    console.log("no results");
    return;
  }
  for (const row of rows) {
    console.log(`  ${when(row.at)}  ${row.type}/${row.kind} ${row.id}`);
    console.log(`    ${row.snippet.replace(/\s+/g, " ").slice(0, 240)}`);
  }
}

function cmdDoctor(): void {
  const db = openRead();
  const size = statSync(dbPath()).size;
  const report = stats(db, size, schemaVersion(db));
  const integrity = traceIntegrity(db);
  const sync = (() => {
    try {
      return db
        .prepare(
          "SELECT source_key, last_time, updated_at, sessions FROM sync_state ORDER BY source_key",
        )
        .all() as Array<{ source_key: string; last_time: number; updated_at: number; sessions: number }>;
    } catch {
      return [];
    }
  })();
  const memory = (() => {
    try {
      const count = (table: string) =>
        (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      return {
        engrams: count("engram"),
        threads: count("thread"),
        decisions: count("decision"),
        core: count("core_entry"),
        openQuestions: count("question WHERE status = 'open'"),
      };
    } catch {
      return null;
    }
  })();
  const vault = (() => {
    const root = vaultPath();
    if (!existsSync(root)) return null;
    const status = Bun.spawnSync({
      cmd: ["git", "-C", root, "status", "--porcelain"],
      stdout: "pipe",
      stderr: "pipe",
    });
    const dirty =
      status.exitCode !== 0
        ? -1
        : status.stdout
            .toString()
            .split("\n")
            .filter((line) => line.trim().length > 0).length;
    let drift: ReturnType<typeof vaultDrift> | null = null;
    let driftError: string | null = null;
    try {
      drift = vaultDrift(db, openVault(brainHome()));
    } catch (error) {
      driftError = error instanceof Error ? error.message : String(error);
    }
    return { root, dirty, drift, driftError };
  })();
  db.close();

  const warnings: string[] = [];
  if (report.traces === 0) warnings.push("no traces banked");
  if (report.pending > 0) warnings.push(`${report.pending} conversations pending extraction`);
  if (report.truncated > 0) warnings.push(`${report.truncated} traces hit the size cap`);
  if (integrity.ftsRows !== integrity.traces) {
    warnings.push(`FTS index has ${integrity.ftsRows} rows for ${integrity.traces} traces`);
  }
  if (integrity.orphanSources > 0) {
    warnings.push(`${integrity.orphanSources} traces reference a missing source`);
  }
  if (integrity.quickCheck !== "ok") warnings.push(`sqlite check: ${integrity.quickCheck}`);
  if (vault?.dirty === -1) warnings.push("vault git status failed");
  if (vault && vault.dirty > 0) warnings.push(`vault has ${vault.dirty} uncommitted change(s)`);
  if (vault?.driftError) warnings.push(`vault drift check failed: ${vault.driftError}`);
  if (vault?.drift && !vault.drift.inSync) {
    const drift = vault.drift;
    const issues =
      drift.missingInIndex.length +
      drift.missingInVault.length +
      drift.mismatched.length +
      drift.missingEvidence.length;
    warnings.push(`vault and index differ in ${issues} place(s); run brain reindex --check`);
  }
  if (report.lastAt && Date.now() - report.lastAt > 7 * 24 * 3600 * 1000) {
    warnings.push(`last trace is ${when(report.lastAt)}`);
  }

  console.log(`brain home  ${brainHome()}`);
  console.log(`database    ${human(report.sizeBytes)} (schema v${report.schemaVersion})`);
  console.log(`traces      ${report.traces} across ${report.sessions} sessions`);
  console.log(`fts rows    ${integrity.ftsRows}`);
  console.log(`pending     ${report.pending}`);
  console.log(`truncated   ${report.truncated}`);
  console.log(`sqlite      ${integrity.quickCheck}`);
  for (const row of sync) {
    console.log(
      `sync        ${row.source_key} at ${when(row.last_time)} (${row.sessions} scanned last run, checked ${when(row.updated_at)})`,
    );
  }
  if (memory) {
    console.log(
      `memory      ${memory.engrams} engrams, ${memory.threads} threads, ${memory.decisions} decisions, ${memory.core} core entries`,
    );
    if (memory.openQuestions > 0) console.log(`questions   ${memory.openQuestions} open`);
  }
  if (vault) {
    console.log(`vault       ${vault.dirty === 0 ? "clean" : vault.dirty < 0 ? "unreadable" : `${vault.dirty} uncommitted`}`);
    if (vault.driftError) {
      console.log("vault sync  check failed");
    } else if (vault.drift) {
      console.log(`vault sync  ${vault.drift.inSync ? "in sync" : "drift detected"}`);
    }
  }
  console.log(`warnings    ${warnings.length === 0 ? "none" : warnings.join("; ")}`);
}

function cmdBackup(): void {
  const out = flag("out") ?? positionals()[0];
  if (!out) {
    console.error("usage: brain backup --out <path>");
    process.exit(1);
  }
  requireDatabase();
  const db = new Database(dbPath(), { readonly: true });
  try {
    backup(db, out);
  } finally {
    db.close();
  }
  console.log(`backup written to ${out}`);
}

function jsonOut(value: unknown): boolean {
  if (!has("json")) return false;
  console.log(JSON.stringify(value, null, 2));
  return true;
}

function resolveThread(db: ReturnType<typeof openBrain>, ref: string): string {
  const thread = findThread(db, ref);
  if (!thread) throw new Error(`unknown thread: ${ref}`);
  return thread.id;
}

function printThreadLine(thread: ThreadRow, indent = ""): void {
  const status = thread.status === "active" ? "" : ` [${thread.status}]`;
  console.log(`${indent}${thread.slug}${status}  ${thread.title}`);
  if (thread.goal) console.log(`${indent}  goal: ${thread.goal}`);
  if (thread.next_action) console.log(`${indent}  next: ${thread.next_action}`);
  if (thread.status_reason) console.log(`${indent}  why:  ${thread.status_reason}`);
  if (thread.outcome) console.log(`${indent}  outcome: ${thread.outcome}`);
}

async function cmdAdd(): Promise<void> {
  const claim = positionals().join(" ").trim();
  if (!claim) {
    console.error('usage: brain add <claim> [--kind K] [--thread REF] [--confidence N] [--evidence TRACE]...');
    process.exit(1);
  }
  const threadRef = flag("thread");
  let threadId: string | null = null;
  if (threadRef) {
    const read = openRead();
    try {
      threadId = resolveThread(read, threadRef);
    } finally {
      read.close();
    }
  }
  const payload = {
    claim,
    kind: flag("kind") ?? "fact",
    subjectId: flag("subject") ?? null,
    predicate: flag("predicate") ?? null,
    objectText: flag("object") ?? null,
    confidence: num("confidence"),
    origin: flag("origin") ?? "stated",
    polarity: flag("polarity") ?? "positive",
    status: flag("status") ?? "active",
    threadId,
    evidence: multi("evidence"),
  };
  if (await daemonHealth()) {
    const response = await daemonFetch("/v1/engram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response || !response.ok) {
      const detail = response ? await response.text() : "daemon is unreachable";
      throw new Error(`daemon refused add: ${detail}`);
    }
    const result = (await response.json()) as { id: string; created: boolean; evidence: string[] };
    if (jsonOut({ ...result, via: "daemon" })) return;
    console.log(`${result.created ? "added" : "exists"} ${result.id}`);
    console.log(`evidence ${result.evidence.join(", ")}`);
    return;
  }
  const db = openBrain();
  try {
    const result = addEngram(db, payload, openVault());
    if (jsonOut({ ...result, via: "direct" })) return;
    console.log(`${result.created ? "added" : "exists"} ${result.id}`);
    console.log(`evidence ${result.evidence.join(", ")}`);
  } finally {
    db.close();
  }
}

function cmdEngram(): void {
  const parts = positionals();
  const sub = parts[0] ?? "list";
  const db = sub === "list" ? openRead() : openBrain();
  try {
    if (sub === "list") {
      const status = flag("status") ?? "active";
      const rows = listEngrams(db, {
        status: status === "all" ? undefined : status,
        kind: flag("kind"),
        origin: flag("origin"),
        limit: flag("limit") ? Number(flag("limit")) : 20,
      });
      if (jsonOut(rows)) return;
      if (rows.length === 0) {
        console.log("no engrams");
        return;
      }
      for (const row of rows) {
        const predicate = row.predicate ? ` ${row.predicate}` : "";
        const object = row.object_text ? ` → ${row.object_text}` : "";
        console.log(`${row.id}  [${row.kind}/${row.status}] ${row.confidence}${predicate}${object}`);
        console.log(`  ${row.claim}`);
      }
      return;
    }

    if (sub === "retract" || sub === "restore") {
      const ref = parts[1];
      if (!ref) {
        console.error(`usage: brain engram ${sub} <engram-id>`);
        process.exit(1);
      }
      const vault = initVault(brainHome());
      if (sub === "retract") {
        const by = flag("by") ?? null;
        const row = setEngramStatus(db, ref, by ? "superseded" : "retracted", vault, by);
        if (jsonOut(row)) return;
        console.log(`${row.id} ${row.status}${row.superseded_by ? ` (by ${row.superseded_by})` : ""}`);
        return;
      }
      const row = setEngramStatus(db, ref, "active", vault, null);
      if (jsonOut(row)) return;
      console.log(`${row.id} active`);
      return;
    }

    console.error("usage: brain engram list [--status S] [--kind K] [--origin O] [--limit N] [--json]");
    console.error("       brain engram retract <id> [--by REPLACEMENT] [--json]");
    console.error("       brain engram restore <id> [--json]");
    process.exit(1);
  } finally {
    db.close();
  }
}

function cmdCore(): void {
  const parts = positionals();
  const db = openBrain();
  try {
    if (parts[0] === "add") {
      const content = parts.slice(1).join(" ").trim();
      if (!content) {
        console.error(
          "usage: brain core add <content> --section SECTION [--label NAME] [--pinned] [--evidence ENGRAM]...",
        );
        process.exit(1);
      }
      const vault = openVault();
      const result = addCoreEntry(db, {
        section: flag("section") ?? "identity",
        content,
        label: flag("label") ?? null,
        pinned: has("pinned"),
        threadId: flag("thread") ? resolveThread(db, flag("thread")!) : null,
      }, vault);
      const linked: string[] = [];
      for (const ref of multi("evidence")) {
        const engram = findEngram(db, ref);
        if (!engram) throw new Error(`unknown engram: ${ref}`);
        addCoreLink(db, result.id, "evidence", engram.id, Date.now(), vault);
        linked.push(engram.id);
      }
      if (jsonOut({ ...result, evidence: linked })) return;
      console.log(`${result.created ? "added" : "exists"} ${result.id}`);
      if (linked.length > 0) console.log(`evidence ${linked.join(", ")}`);
      return;
    }

    if (parts[0] === "promote") {
      const ref = parts[1];
      if (!ref) {
        console.error("usage: brain core promote <engram-id> [--section S] [--label NAME] [--pinned] [--json]");
        process.exit(1);
      }
      let id = ref;
      let engram = getEngram(db, id);
      if (!engram) {
        const matches = db
          .prepare("SELECT id FROM engram WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2")
          .all(`${ref}%`) as Array<{ id: string }>;
        if (matches.length === 1) {
          id = matches[0].id;
          engram = getEngram(db, id);
        }
      }
      if (!engram) throw new Error(`unknown engram: ${ref}`);
      if (engram.status !== "active") throw new Error(`engram ${engram.id} is ${engram.status}; only active engrams can be promoted`);
      const vault = openVault();
      const result = addCoreEntry(
        db,
        {
          section: flag("section") ?? "identity",
          content: engram.claim,
          label: flag("label") ?? engram.kind,
          origin: "consolidated",
          confidence: engram.confidence ?? undefined,
          pinned: has("pinned"),
          threadId: engram.thread_id,
          supportCount: engram.evidence.length,
        },
        vault,
      );
      addCoreLink(db, result.id, "evidence", engram.id, Date.now(), vault);
      if (jsonOut({ ...result, engram: engram.id })) return;
      console.log(`${result.created ? "promoted" : "exists"} ${result.id} from ${engram.id}`);
      return;
    }

    if (parts[0] === "sync") {
      const apply = has("apply");
      const vault = apply ? initVault(brainHome()) : openVault();
      const report = syncCore(db, vault, {
        apply,
        minConfidence: flag("min-confidence") ? Number(flag("min-confidence")) : undefined,
      });
      if (jsonOut(report)) return;
      console.log(`engrams     ${report.engrams} identity engram(s)`);
      console.log(`proposals   ${report.proposals.length}`);
      if (report.applied) {
        console.log(`core        ${report.created.length} new, ${report.existing.length} already present`);
        console.log(`links       ${report.links} evidence link(s)`);
      } else {
        console.log("dry run     nothing written; pass --apply");
      }
      for (const proposal of report.proposals) {
        console.log(`  ${proposal.section}/${proposal.label}  ${proposal.content}`);
        console.log(`    ${proposal.engrams.length} engram(s): ${proposal.engrams.join(", ")}`);
      }
      return;
    }

    if (parts[0] === "retract" || parts[0] === "restore") {
      const ref = parts[1];
      if (!ref) {
        console.error(`usage: brain core ${parts[0]} <core-id>`);
        process.exit(1);
      }
      const vault = initVault(brainHome());
      if (parts[0] === "retract") {
        const by = flag("by") ?? null;
        const row = setCoreStatus(db, ref, by ? "superseded" : "retracted", vault, by);
        if (jsonOut(row)) return;
        console.log(`${row.id} ${row.status}${row.superseded_by ? ` (by ${row.superseded_by})` : ""}`);
        return;
      }
      const row = setCoreStatus(db, ref, "active", vault, null);
      if (jsonOut(row)) return;
      console.log(`${row.id} active`);
      return;
    }

    const entries = listCoreEntries(db, {
      section: flag("section"),
      limit: flag("limit") ? Number(flag("limit")) : 100,
    });
    if (jsonOut(entries)) return;
    if (entries.length === 0) {
      console.log("core is empty; use \"brain core add\" to add a durable entry");
      return;
    }
    let section = "";
    for (const entry of entries) {
      if (entry.section !== section) {
        section = String(entry.section);
        console.log(`\n${section}`);
      }
      const pin = Number(entry.pinned) === 1 ? "*" : " ";
      const label = entry.label ? `${entry.label}: ` : "";
      console.log(`${pin} ${label}${entry.content}`);
    }
  } finally {
    db.close();
  }
}

function cmdThread(): void {
  const parts = positionals();
  const sub = parts[0] ?? "list";
  const db = openBrain();
  try {
    if (sub === "new") {
      const title = parts.slice(1).join(" ").trim();
      if (!title) {
        console.error("usage: brain thread new <title> [--slug S] [--goal G] [--next A] [--status S]");
        process.exit(1);
      }
      const parent = flag("parent");
      const result = createThread(db, {
        title,
        slug: flag("slug"),
        goal: flag("goal") ?? null,
        nextAction: flag("next") ?? null,
        status: flag("status") ?? "active",
        parentId: parent ? resolveThread(db, parent) : null,
      }, openVault());
      if (jsonOut(result)) return;
      printThreadLine(result.thread);
      console.log(result.created ? "" : "(existing)");
      return;
    }

    if (sub === "list") {
      const threads = listThreads(db, {
        status: flag("status") ?? "all",
        limit: flag("limit") ? Number(flag("limit")) : 50,
      });
      if (jsonOut(threads)) return;
      if (threads.length === 0) {
        console.log("no threads; use \"brain thread new\" to open one");
        return;
      }
      for (const thread of threads) printThreadLine(thread);
      return;
    }

    const ref = parts[1];
    if (!ref) {
      console.error("usage: brain thread show|set|link <ref> ...");
      process.exit(1);
    }

    if (sub === "show") {
      const depth = flag("depth") ? Number(flag("depth")) : 2;
      const context = threadContext(db, ref, depth);
      if (jsonOut(context)) return;
      printThreadLine(context.thread);
      if (context.links.length > 0) {
        console.log("\nlinks");
        for (const link of context.links) console.log(`  ${link.relation} ${link.target_id}`);
      }
      if (context.decisions.length > 0) {
        console.log("\ndecisions");
        for (const decision of context.decisions) {
          console.log(`  ${decision.id}  ${decision.statement}`);
          if (decision.rationale) console.log(`    because ${decision.rationale}`);
        }
      }
      if (context.engrams.length > 0) {
        console.log("\nengrams");
        for (const engram of context.engrams) console.log(`  ${engram.id}  ${engram.claim}`);
      }
      if (context.dependencies.length > 0) {
        console.log("\ndepends on");
        const walk = (contexts: typeof context.dependencies, indent: string) => {
          for (const context of contexts) {
            printThreadLine(context.thread, indent);
            walk(context.dependencies, `${indent}  `);
          }
        };
        walk(context.dependencies, "  ");
      }
      return;
    }

    if (sub === "set") {
      const thread = updateThread(db, ref, {
        status: flag("status") ?? undefined,
        statusReason: flag("reason") ?? undefined,
        nextAction: flag("next") ?? undefined,
        outcome: flag("outcome") ?? undefined,
        goal: flag("goal") ?? undefined,
      }, openVault());
      if (jsonOut(thread)) return;
      printThreadLine(thread);
      return;
    }

    if (sub === "link") {
      const relation = parts[2];
      const target = parts[3];
      if (!relation || !target) {
        console.error("usage: brain thread link <ref> <produced|depends_on|about|supersedes> <target-id>");
        process.exit(1);
      }
      linkThread(db, ref, relation, target, openVault());
      console.log(`${ref} --${relation}--> ${target}`);
      return;
    }

    if (sub === "adopt") {
      const thread = findThread(db, ref);
      if (!thread) throw new Error(`unknown thread: ${ref}`);
      const query = flag("query");
      const limit = flag("limit") ? Number(flag("limit")) : 20;
      const ids = new Set<string>();
      if (query) {
        for (const hit of searchMemory(db, query, { kind: "engram", limit })) {
          if (hit.type === "engram") ids.add(hit.id);
        }
      }
      for (const id of parts.slice(2)) ids.add(id);
      if (ids.size === 0) {
        console.error("usage: brain thread adopt <ref> <engram-id>... | --query TEXT [--limit N]");
        process.exit(1);
      }
      const vault = openVault();
      const adopted: string[] = [];
      const unchanged: string[] = [];
      for (const id of ids) {
        const result = attachEngramThread(db, id, thread.id, vault);
        if (result.changed) adopted.push(result.id);
        else unchanged.push(result.id);
      }
      const report = { thread: thread.id, adopted, unchanged };
      if (jsonOut(report)) return;
      console.log(`${thread.slug}: adopted ${adopted.length}, already there ${unchanged.length}`);
      for (const id of adopted) console.log(`  + ${id}`);
      return;
    }

    console.error(`unknown thread command: ${sub}`);
    process.exit(1);
  } finally {
    db.close();
  }
}

function cmdDecision(): void {
  const parts = positionals();
  const sub = parts[0] ?? "list";
  const db = openBrain();
  try {
    if (sub === "add") {
      const statement = parts.slice(1).join(" ").trim();
      if (!statement) {
        console.error("usage: brain decision add <statement> [--thread REF] [--rationale R] [--alternative A]...");
        process.exit(1);
      }
      const threadRef = flag("thread");
      const result = createDecision(db, {
        statement,
        threadId: threadRef ? resolveThread(db, threadRef) : null,
        rationale: flag("rationale") ?? null,
        alternatives: multi("alternative"),
        evidence: multi("evidence"),
        traceId: flag("trace") ?? null,
      }, openVault());
      if (jsonOut(result)) return;
      console.log(`${result.created ? "added" : "exists"} ${result.decision.id} (engram ${result.decision.engram_id})`);
      return;
    }

    if (sub === "list") {
      const threadRef = flag("thread");
      const decisions = listDecisions(db, {
        threadId: threadRef ? resolveThread(db, threadRef) : undefined,
        status: flag("status") ?? "active",
        limit: flag("limit") ? Number(flag("limit")) : 50,
      });
      if (jsonOut(decisions)) return;
      if (decisions.length === 0) {
        console.log("no decisions");
        return;
      }
      for (const decision of decisions) {
        console.log(`${when(decision.decided_at)}  ${decision.status.padEnd(9)} ${decision.id}`);
        console.log(`  ${decision.statement}`);
        if (decision.rationale) console.log(`  because ${decision.rationale}`);
        if (decision.alternatives) console.log(`  rejected ${decision.alternatives}`);
      }
      return;
    }

    if (sub === "reverse") {
      const ref = parts[1];
      if (!ref) {
        console.error("usage: brain decision reverse <id> [--by <replacement-id>]");
        process.exit(1);
      }
      const result = reverseDecision(db, ref, flag("by") ?? null, openVault());
      if (jsonOut(result)) return;
      console.log(`${result.id} is ${result.status}${result.superseded_by ? ` (by ${result.superseded_by})` : ""}`);
      return;
    }

    console.error(`unknown decision command: ${sub}`);
    process.exit(1);
  } finally {
    db.close();
  }
}

function cmdQuestion(): void {
  const sub = positionals()[0] ?? "list";
  const db = sub === "list" ? openRead() : openBrain();
  try {
    if (sub === "list") {
      const rows = listQuestions(db, {
        status: flag("status"),
        limit: flag("limit") ? Number(flag("limit")) : 20,
      });
      if (jsonOut(rows)) return;
      if (rows.length === 0) {
        console.log("no questions");
        return;
      }
      for (const row of rows) {
        console.log(`${row.id}  [${row.type}] ${row.status}`);
        console.log(`  ${row.question}`);
        if (row.options) console.log(`  options: ${row.options}`);
        if (row.answer) console.log(`  answer:  ${row.answer}`);
      }
      return;
    }

    if (sub === "answer") {
      const ref = positionals()[1];
      const text = positionals().slice(2).join(" ");
      if (!ref || !text) {
        console.error(
          "usage: brain question answer <id> <text> [--promote] [--claim TEXT] [--kind KIND] [--predicate P] [--object O] [--json]",
        );
        process.exit(1);
      }
      if (has("promote")) {
        const result = resolveQuestion(db, initVault(brainHome()), ref, text, {
          claim: flag("claim"),
          kind: flag("kind"),
          predicate: flag("predicate"),
          object: flag("object"),
        });
        if (jsonOut(result)) return;
        console.log(`${result.question.id} answered`);
        const resolution = result.resolution;
        if (resolution) {
          if (resolution.created) console.log(`  created ${resolution.created}`);
          if (resolution.winner) console.log(`  winner  ${resolution.winner}`);
          if (resolution.activated) console.log(`  activated ${resolution.activated}`);
          if (resolution.superseded.length > 0) {
            console.log(`  superseded ${resolution.superseded.join(", ")}`);
          }
        }
        return;
      }
      const row = answerQuestion(db, ref, text);
      if (jsonOut(row)) return;
      console.log(`${row.id} answered`);
      return;
    }

    if (sub === "dismiss") {
      const ref = positionals()[1];
      if (!ref) {
        console.error("usage: brain question dismiss <id> [--reason TEXT] [--json]");
        process.exit(1);
      }
      const row = dismissQuestion(db, ref, flag("reason") ?? null);
      if (jsonOut(row)) return;
      console.log(`${row.id} dismissed`);
      return;
    }

    console.error("usage: brain question list [--status open|answered|all] [--limit N] [--json]");
    console.error("       brain question answer <id> <text> [--promote] [--claim TEXT] [--json]");
    console.error("       brain question dismiss <id> [--reason TEXT] [--json]");
    process.exit(1);
  } finally {
    db.close();
  }
}

function opencodeConfigPath(): string {
  return process.env.OPENCODE_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "opencode.json");
}

function cmdEntity(): void {
  const parts = positionals();
  const sub = parts[0] ?? "list";
  const db = sub === "list" || sub === "show" ? openRead() : openBrain();
  try {
    if (sub === "add") {
      const name = parts.slice(1).join(" ").trim();
      if (!name) {
        console.error(
          "usage: brain entity add <name> [--type T] [--summary S] [--alias A]... [--new] [--json]",
        );
        process.exit(1);
      }
      const vault = initVault(brainHome());
      const type = flag("type") ?? "person";
      const result = createEntity(
        db,
        { type, canonicalName: name, summary: flag("summary") ?? null, fresh: has("new") },
        vault,
      );
      const aliases: string[] = [];
      for (const alias of multi("alias")) {
        addEntityAlias(db, result.id, alias, { source: "manual" }, vault);
        aliases.push(alias);
      }
      if (jsonOut({ ...result, type, aliases })) return;
      console.log(`${result.created ? "added" : "exists"} ${result.id}`);
      console.log(`${type} ${name}`);
      if (aliases.length > 0) console.log(`aliases ${aliases.join(", ")}`);
      return;
    }

    if (sub === "list") {
      const status = flag("status");
      const rows = listEntities(db, {
        type: flag("type"),
        status: status === "all" ? undefined : status ?? "active",
        limit: flag("limit") ? Number(flag("limit")) : 50,
      });
      if (jsonOut(rows)) return;
      if (rows.length === 0) {
        console.log("no entities");
        return;
      }
      for (const row of rows) {
        const merged = row.merged_into ? ` -> ${row.merged_into}` : "";
        console.log(`${row.id}  [${row.type}/${row.status}] ${row.canonical_name}${merged}`);
        const aliases = entityAliases(db, row.id);
        if (aliases.length > 0) console.log(`  aliases: ${aliases.join(", ")}`);
        if (row.mention_count > 0) console.log(`  mentions: ${row.mention_count}`);
      }
      return;
    }

    if (sub === "show") {
      const ref = parts[1];
      if (!ref) {
        console.error("usage: brain entity show <ref> [--json]");
        process.exit(1);
      }
      const entity = findEntity(db, ref);
      if (!entity) throw new Error(`unknown entity: ${ref}`);
      const survivor = entity.status === "merged" ? resolveEntity(db, ref) : entity;
      const aliases = entityAliases(db, entity.id);
      const engrams = entityEngrams(db, entity.id, flag("limit") ? Number(flag("limit")) : 50);
      const mentions = entityMentions(db, entity.id, flag("limit") ? Number(flag("limit")) : 20);
      if (jsonOut({ entity, survivor, aliases, engrams, mentions })) return;
      console.log(`${entity.id}  ${entity.type}  ${entity.canonical_name}`);
      console.log(`status      ${entity.status}${entity.merged_into ? ` -> ${survivor.id} ${survivor.canonical_name}` : ""}`);
      if (entity.summary) console.log(`summary     ${entity.summary}`);
      if (aliases.length > 0) console.log(`aliases     ${aliases.join(", ")}`);
      console.log(`mentions    ${entity.mention_count}${mentions.length > 0 ? ` (${mentions.length} shown)` : ""}`);
      if (engrams.length > 0) {
        console.log("engrams");
        for (const engram of engrams) {
          console.log(`  ${String(engram.id)}  ${String(engram.claim)}`);
        }
      }
      return;
    }

    if (sub === "alias") {
      const ref = parts[1];
      const alias = parts.slice(2).join(" ").trim();
      if (!ref || !alias) {
        console.error("usage: brain entity alias <ref> <alias> [--source S] [--json]");
        process.exit(1);
      }
      const result = addEntityAlias(
        db,
        ref,
        alias,
        { source: flag("source") ?? "manual" },
        initVault(brainHome()),
      );
      if (jsonOut({ entity: result.entity.id, alias, created: result.created })) return;
      console.log(`${result.created ? "added" : "exists"} alias "${alias}" on ${result.entity.id}`);
      return;
    }

    if (sub === "merge") {
      const source = parts[1];
      const target = parts[2];
      if (!source || !target) {
        console.error("usage: brain entity merge <source> <target> [--json]");
        process.exit(1);
      }
      const result = mergeEntity(db, source, target, initVault(brainHome()));
      if (jsonOut(result)) return;
      console.log(`merged ${result.source.id} into ${result.target.id} (${result.target.canonical_name})`);
      return;
    }

    if (sub === "unmerge") {
      const ref = parts[1];
      if (!ref) {
        console.error("usage: brain entity unmerge <ref> [--json]");
        process.exit(1);
      }
      const row = unmergeEntity(db, ref, initVault(brainHome()));
      if (jsonOut(row)) return;
      console.log(`${row.id} active`);
      return;
    }

    if (sub === "link") {
      const ref = parts[1];
      const engramRef = parts[2];
      if (!ref || !engramRef) {
        console.error("usage: brain entity link <ref> <engram-id> [--as subject|object] [--json]");
        process.exit(1);
      }
      const role = flag("as") ?? "subject";
      if (role !== "subject" && role !== "object") throw new Error("--as must be subject or object");
      const result = linkEngramEntity(db, engramRef, ref, role, initVault(brainHome()));
      if (jsonOut({ ...result, role })) return;
      console.log(`linked ${result.engramId} to ${result.entityId} as ${role}`);
      return;
    }

    if (sub === "scan") {
      const ref = parts[1] ?? null;
      const report = scanEntityMentions(db, ref, {
        limit: flag("limit") ? Number(flag("limit")) : 5000,
      });
      if (jsonOut(report)) return;
      console.log(`entities    ${report.entities}`);
      console.log(`traces      ${report.traces}`);
      console.log(`mentions    ${report.mentions} new`);
      return;
    }

    if (sub === "candidates") {
      const report = generateEntityCandidates(db, {
        minScore: flag("min-score") ? Number(flag("min-score")) : undefined,
        type: flag("type"),
        limit: flag("limit") ? Number(flag("limit")) : undefined,
      });
      const rows = listEntityCandidates(db, {
        status: "pending",
        limit: flag("limit") ? Number(flag("limit")) : 20,
      });
      if (jsonOut({ ...report, candidates: rows })) return;
      console.log(`entities    ${report.entities}`);
      console.log(`pairs       ${report.pairs} above threshold`);
      console.log(`created     ${report.created} new candidate(s)`);
      if (rows.length === 0) {
        console.log("no pending candidates");
        return;
      }
      for (const row of rows) {
        console.log(`${row.id}  ${row.score}  ${row.left.canonical_name} <-> ${row.right.canonical_name}`);
        if (row.reasons.length > 0) console.log(`  ${row.reasons.join(" · ")}`);
      }
      return;
    }

    if (sub === "accept") {
      const ref = parts[1];
      if (!ref) {
        console.error("usage: brain entity accept <candidate-id> [--winner ENTITY] [--json]");
        process.exit(1);
      }
      const result = acceptEntityCandidate(
        db,
        ref,
        { winner: flag("winner") },
        initVault(brainHome()),
      );
      if (jsonOut(result)) return;
      console.log(`accepted ${result.candidate.id}`);
      console.log(`merged   ${result.loser.id} (${result.loser.canonical_name}) into ${result.winner.id} (${result.winner.canonical_name})`);
      return;
    }

    if (sub === "reject") {
      const ref = parts[1];
      if (!ref) {
        console.error("usage: brain entity reject <candidate-id> [--reason TEXT] [--json]");
        process.exit(1);
      }
      const row = rejectEntityCandidate(db, ref, flag("reason") ?? null);
      if (jsonOut(row)) return;
      console.log(`${row.id} rejected`);
      return;
    }

    console.error("usage: brain entity add <name> [--type T] [--summary S] [--alias A]... [--new] [--json]");
    console.error("       brain entity list [--type T] [--status S|all] [--limit N] [--json]");
    console.error("       brain entity show <ref> [--json]");
    console.error("       brain entity alias <ref> <alias> [--source S] [--json]");
    console.error("       brain entity merge <source> <target> [--json]");
    console.error("       brain entity unmerge <ref> [--json]");
    console.error("       brain entity link <ref> <engram-id> [--as subject|object] [--json]");
    console.error("       brain entity scan [ref] [--limit N] [--json]");
    console.error("       brain entity candidates [--type T] [--min-score N] [--limit N] [--json]");
    console.error("       brain entity accept <candidate-id> [--winner ENTITY] [--json]");
    console.error("       brain entity reject <candidate-id> [--reason TEXT] [--json]");
    process.exit(1);
  } finally {
    db.close();
  }
}

function cmdMcpConfig(): void {
  const entry = {
    type: "local",
    command: [process.execPath, join(import.meta.dir, "main.ts"), "mcp"],
    environment: { BRAIN_HOME: brainHome() },
    enabled: true,
  };
  const target = opencodeConfigPath();
  if (has("write")) {
    let config: Record<string, unknown> = {};
    if (existsSync(target)) {
      try {
        config = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
      } catch (error) {
        throw new Error(`cannot parse ${target}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const mcp = (
      typeof config.mcp === "object" && config.mcp !== null ? config.mcp : (config.mcp = {})
    ) as Record<string, unknown>;
    const servers = (
      typeof mcp.servers === "object" && mcp.servers !== null ? mcp.servers : (mcp.servers = {})
    ) as Record<string, unknown>;
    const current = servers.brain;
    if (current && JSON.stringify(current) === JSON.stringify(entry)) {
      if (jsonOut({ path: target, entry, written: false })) return;
      console.log(`already configured in ${target}`);
      return;
    }
    if (current && !has("force")) {
      throw new Error(`${target} already has a different brain server; pass --force to replace it`);
    }
    if (existsSync(target)) {
      const backup = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(target, backup);
      console.log(`backup ${backup}`);
    }
    servers.brain = entry;
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`);
    if (jsonOut({ path: target, entry, written: true })) return;
    console.log(`wrote ${target}`);
    console.log("restart OpenCode to load the brain MCP server");
    return;
  }
  console.log(JSON.stringify({ mcp: { servers: { brain: entry } } }, null, 2));
}

function quoteUnit(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function serviceUnit(): string {
  const ingest = flag("ingest-every") ?? process.env.BRAIN_INGEST_EVERY_SECONDS;
  const lines = [
    "[Unit]",
    "Description=brain daemon (local agent memory)",
    "After=default.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${quoteUnit(process.execPath)} ${quoteUnit(join(import.meta.dir, "braind.ts"))}`,
    `Environment=${quoteUnit(`BRAIN_HOME=${brainHome()}`)}`,
  ];
  if (ingest && Number(ingest) > 0) {
    lines.push(`Environment=${quoteUnit(`BRAIN_INGEST_EVERY_SECONDS=${ingest}`)}`);
  }
  lines.push(
    "Restart=on-failure",
    "RestartSec=2",
    "KillMode=mixed",
    "TimeoutStopSec=15",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  );
  return lines.join("\n");
}

function cmdUnit(): void {
  const unit = serviceUnit();
  if (!has("install")) {
    if (jsonOut({ unit })) return;
    console.log(unit.trimEnd());
    return;
  }
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  const target = join(configHome, "systemd", "user", "brain.service");
  const existed = existsSync(target);
  if (existed && !has("force")) {
    throw new Error(`${target} already exists; pass --force to replace it`);
  }
  mkdirSync(join(configHome, "systemd", "user"), { recursive: true });
  writeFileSync(target, unit, { mode: 0o644 });
  if (jsonOut({ path: target, unit, written: true })) return;
  console.log(`wrote ${target}`);
  console.log("next:");
  console.log("  systemctl --user daemon-reload");
  console.log("  systemctl --user enable --now brain.service");
  console.log("  systemctl --user status brain.service");
}

function cmdReview(): void {
  const db = openRead();
  try {
    const kind = flag("kind") ?? "all";
    if (!["all", "candidates", "questions", "disputes"].includes(kind)) {
      throw new Error("--kind must be all, candidates, questions, or disputes");
    }
    const report = reviewQueue(db, {
      kind: kind as "all" | "candidates" | "questions" | "disputes",
      limit: flag("limit") ? Number(flag("limit")) : 10,
    });
    if (jsonOut(report)) return;

    console.log(`review ${when(report.generatedAt)}`);
    console.log(
      `queue  ${report.counts.total} item(s): ${report.counts.candidates} candidates · ` +
        `${report.counts.questions} questions · ${report.counts.disputes} disputes`,
    );
    if (report.counts.total === 0) return;

    if (report.candidates.length > 0) {
      console.log("\ncandidates");
      for (const row of report.candidates) {
        console.log(`${row.id}  ${row.score}  ${row.left.name} <-> ${row.right.name}`);
        if (row.reasons.length > 0) console.log(`  ${row.reasons.join(" · ")}`);
        console.log(`  ${row.action}`);
      }
    }
    if (report.questions.length > 0) {
      console.log("\nquestions");
      for (const row of report.questions) {
        console.log(`${row.id}  [${row.type}] ${row.question}`);
        console.log(`  ${row.action}`);
      }
    }
    if (report.disputes.length > 0) {
      console.log("\ndisputes");
      for (const row of report.disputes) {
        console.log(`${row.id}  ${row.claim}`);
        console.log(`  ${row.action}`);
      }
    }
  } finally {
    db.close();
  }
}

function cmdBrief(): void {
  const db = openRead();
  try {
    const threadRef = flag("thread");
    if (threadRef && !findThread(db, threadRef)) throw new Error(`unknown thread: ${threadRef}`);
    const brief = buildBriefing(db, {
      threadRef,
      limit: flag("limit") ? Number(flag("limit")) : 5,
    });
    if (jsonOut(brief)) return;

    console.log(`briefing ${when(brief.generatedAt)}`);
    if (brief.focus) console.log(`focus   ${brief.focus.slug}  ${brief.focus.title}`);
    console.log(
      `fresh   last trace ${when(brief.freshness.lastTraceAt)} · last sync ${when(brief.freshness.lastSyncAt)} · ` +
        `${brief.freshness.pendingExtraction} pending · ${brief.freshness.openQuestions} questions`,
    );

    if (brief.threads.length > 0) {
      console.log("\nthreads");
      for (const thread of brief.threads) {
        const via = thread.dependencyOf ? ` (via ${thread.dependencyOf})` : "";
        console.log(`  ${thread.slug} [${thread.status}] ${thread.title}${via}`);
        if (thread.nextAction) console.log(`    next: ${thread.nextAction}`);
        if (thread.statusReason) console.log(`    why:  ${thread.statusReason}`);
      }
    }

    if (brief.decisions.length > 0) {
      console.log("\ndecisions");
      for (const decision of brief.decisions) {
        console.log(`  ${decision.statement}`);
        if (decision.rationale) console.log(`    because ${decision.rationale}`);
        if (decision.threadSlug) console.log(`    thread ${decision.threadSlug}`);
      }
    }

    if (brief.core.length > 0) {
      const coreLimit = Math.max(1, (flag("limit") ? Number(flag("limit")) : 5) * 2);
      const shown = brief.core.slice(0, coreLimit);
      console.log("\ncore");
      for (const entry of shown) {
        const label = entry.label ? `${entry.label}: ` : "";
        console.log(`  ${entry.pinned ? "*" : " "} ${entry.section} · ${label}${entry.content}`);
      }
      if (brief.core.length > shown.length) {
        console.log(`  +${brief.core.length - shown.length} more (brain core)`);
      }
    }

    if (brief.engrams.length > 0) {
      console.log("\nengrams");
      for (const engram of brief.engrams) {
        const via = engram.dependencyOf ? ` (via ${engram.dependencyOf})` : "";
        console.log(`  [${engram.kind}] ${engram.claim} · ${engram.evidence} evidence${via}`);
      }
    }

    if (brief.questions.length > 0) {
      console.log("\nopen questions");
      for (const question of brief.questions) console.log(`  ${question.question}`);
    }

    if (brief.recent.length > 0) {
      console.log("\nrecent conversation");
      for (const row of brief.recent) console.log(`  ${when(row.startedAt)}  ${row.snippet}`);
    }
  } finally {
    db.close();
  }
}

function cmdReindex(): void {
  const check = has("check");
  const db = check ? openRead() : openBrain();
  try {
    const vault = check ? openVault(brainHome()) : initVault(brainHome());
    if (check) {
      const drift = vaultDrift(db, vault);
      if (jsonOut(drift)) return;
      console.log(`vault       ${vault.root}`);
      printDrift(drift);
      if (!drift.inSync) process.exitCode = 1;
      return;
    }
    const report = reindexFromVault(db, openVault(), { force: has("force") });
    if (jsonOut(report)) return;
    console.log(`vault       ${vault.root}`);
    console.log(`files       ${report.files}`);
    console.log(`entities    ${report.entities} (${report.entityAliases} aliases, ${report.entitiesRemoved} removed)`);
    console.log(`threads     ${report.threads} (${report.threadLinks} links)`);
    console.log(`engrams     ${report.engrams} (${report.evidence} evidence links)`);
    console.log(`decisions   ${report.decisions}`);
    console.log(`core        ${report.core} (${report.coreLinks} links)`);
    console.log("trace       untouched");
  } finally {
    db.close();
  }
}

function printDrift(drift: ReturnType<typeof vaultDrift>): void {
  console.log(`files       ${drift.files}`);
  console.log(
    `vault       ${drift.vault.entities} entities, ${drift.vault.threads} threads, ${drift.vault.engrams} engrams, ${drift.vault.decisions} decisions, ${drift.vault.core} core`,
  );
  console.log(
    `index       ${drift.index.entities} entities, ${drift.index.threads} threads, ${drift.index.engrams} engrams, ${drift.index.decisions} decisions, ${drift.index.core} core`,
  );
  console.log(`drift       ${drift.inSync ? "none" : "detected"}`);
  for (const id of drift.missingInIndex.slice(0, 10)) console.log(`  missing in index  ${id}`);
  for (const id of drift.missingInVault.slice(0, 10)) console.log(`  missing in vault  ${id}`);
  for (const row of drift.mismatched.slice(0, 10)) {
    console.log(`  mismatched        ${row.kind}:${row.id} (${row.fields.join(", ")})`);
  }
  for (const row of drift.missingEvidence.slice(0, 10)) console.log(`  missing evidence  ${row}`);
  const hidden =
    Math.max(0, drift.missingInIndex.length - 10) +
    Math.max(0, drift.missingInVault.length - 10) +
    Math.max(0, drift.mismatched.length - 10) +
    Math.max(0, drift.missingEvidence.length - 10);
  if (hidden > 0) console.log(`  …${hidden} more`);
}

function cmdSync(): void {
  const vault = initVault(brainHome());
  const result = commitVault(vault, flag("message") ?? "vault: sync");
  if (jsonOut(result)) return;
  if (!result.committed) {
    console.log("vault is clean");
    return;
  }
  console.log(`committed ${result.files.length} change(s) in ${vault.root}`);
  for (const file of result.files) console.log(`  ${file}`);
}

function cmdRead(): void {
  const id = positionals()[0];
  if (!id) {
    console.error("usage: brain read <trace|engram|thread|decision|core id or thread slug>");
    process.exit(1);
  }
  const db = openRead();
  try {
    if (id.startsWith("trc_")) {
      const row = db.prepare("SELECT * FROM trace WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      if (!row) throw new Error(`unknown trace: ${id}`);
      if (jsonOut(row)) return;
      console.log(`${when(Number(row.started_at))}  ${row.kind}  ${row.id}`);
      console.log(`session ${row.session_id}  source ${row.source_id}`);
      if (row.model_provider || row.model_id) console.log(`model   ${row.model_provider ?? "?"}/${row.model_id ?? "?"}`);
      console.log("");
      console.log(String(row.user_text ?? ""));
      if (row.assistant_text) {
        console.log("\n--- assistant ---\n");
        console.log(String(row.assistant_text));
      }
      if (row.truncated) console.log("\n[truncated at capture]");
      return;
    }

    if (id.startsWith("eng_")) {
      const engram = getEngram(db, id);
      if (!engram) throw new Error(`unknown engram: ${id}`);
      if (jsonOut(engram)) return;
      console.log(`${engram.id}  [${engram.kind}] ${engram.status}`);
      console.log(`claim      ${engram.claim}`);
      if (engram.thread_id) console.log(`thread     ${engram.thread_id}`);
      if (engram.subject_id) console.log(`subject    ${engram.subject_id}`);
      if (engram.predicate) console.log(`predicate  ${engram.predicate} ${engram.object_text ?? engram.object_id ?? ""}`);
      console.log(`confidence ${engram.confidence}  origin ${engram.origin}  polarity ${engram.polarity}`);
      console.log(`evidence   ${engram.evidence.join(", ")}`);
      return;
    }

    if (id.startsWith("dec_")) {
      const decision = findDecision(db, id);
      if (!decision) throw new Error(`unknown decision: ${id}`);
      const engram = getEngram(db, decision.engram_id);
      if (jsonOut({ decision, engram })) return;
      console.log(`${decision.id}  ${decision.status}  ${when(decision.decided_at)}`);
      console.log(`statement   ${decision.statement}`);
      if (decision.rationale) console.log(`rationale   ${decision.rationale}`);
      if (decision.alternatives) console.log(`alternatives ${decision.alternatives}`);
      if (decision.thread_id) console.log(`thread      ${decision.thread_id}`);
      console.log(`engram      ${decision.engram_id}`);
      if (engram) console.log(`evidence    ${engram.evidence.join(", ")}`);
      return;
    }

    if (id.startsWith("core_")) {
      const row = db.prepare("SELECT * FROM core_entry WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      if (!row) throw new Error(`unknown core entry: ${id}`);
      if (jsonOut(row)) return;
      console.log(`${row.id}  ${row.section}${Number(row.pinned) === 1 ? "  pinned" : ""}`);
      if (row.label) console.log(`label       ${row.label}`);
      console.log(`status      ${row.status}  origin ${row.origin}  confidence ${row.confidence ?? "—"}`);
      console.log("");
      console.log(String(row.content));
      return;
    }

    const thread = findThread(db, id);
    if (!thread) throw new Error(`unknown record: ${id}`);
    const context = threadContext(db, thread.id, 2);
    if (jsonOut(context)) return;
    printThreadLine(context.thread);
    if (context.links.length > 0) {
      console.log("\nlinks");
      for (const link of context.links) console.log(`  ${link.relation} ${link.target_id}`);
    }
    if (context.decisions.length > 0) {
      console.log("\ndecisions");
      for (const decision of context.decisions) console.log(`  ${decision.id}  ${decision.statement}`);
    }
    if (context.engrams.length > 0) {
      console.log("\nengrams");
      for (const engram of context.engrams) console.log(`  ${engram.id}  ${engram.claim}`);
    }
    if (context.dependencies.length > 0) {
      console.log("\ndepends on");
      const walk = (contexts: typeof context.dependencies, indent: string) => {
        for (const entry of contexts) {
          printThreadLine(entry.thread, indent);
          walk(entry.dependencies, `${indent}  `);
        }
      };
      walk(context.dependencies, "  ");
    }
  } finally {
    db.close();
  }
}

function cmdContext(): void {
  const db = openRead();
  try {
    const threadRef = flag("thread");
    const brief = buildBriefing(db, {
      threadRef,
      limit: flag("limit") ? Number(flag("limit")) : 8,
    });
    if (jsonOut(brief)) return;

    const lines: string[] = [];
    lines.push(`# Memory context · ${when(brief.generatedAt)}`);
    lines.push(
      `freshness: last trace ${when(brief.freshness.lastTraceAt)}, ${brief.freshness.pendingExtraction} pending extraction`,
    );
    if (brief.focus) lines.push(`focus: ${brief.focus.slug} — ${brief.focus.title}`);

    if (brief.core.length > 0) {
      lines.push("\n## Core");
      for (const entry of brief.core) {
        const label = entry.label ? `${entry.label}: ` : "";
        lines.push(`- ${label}${entry.content}`);
      }
    }
    if (brief.threads.length > 0) {
      lines.push("\n## Threads");
      for (const thread of brief.threads) {
        const via = thread.dependencyOf ? ` (via ${thread.dependencyOf})` : "";
        lines.push(`- ${thread.slug} [${thread.status}] ${thread.title}${via}`);
        if (thread.nextAction) lines.push(`  next: ${thread.nextAction}`);
        if (thread.statusReason) lines.push(`  why: ${thread.statusReason}`);
      }
    }
    if (brief.decisions.length > 0) {
      lines.push("\n## Decisions");
      for (const decision of brief.decisions) {
        lines.push(`- ${decision.statement}${decision.rationale ? ` — because ${decision.rationale}` : ""}`);
      }
    }
    if (brief.engrams.length > 0) {
      lines.push("\n## Engrams");
      for (const engram of brief.engrams) lines.push(`- [${engram.kind}] ${engram.claim}`);
    }
    if (brief.questions.length > 0) {
      lines.push("\n## Open questions");
      for (const question of brief.questions) lines.push(`- ${question.question}`);
    }

    const budget = num("budget") ?? 4000;
    let text = lines.join("\n");
    if (text.length > budget) text = `${text.slice(0, budget)}\n…[context truncated at ${budget} chars]`;
    console.log(text);
  } finally {
    db.close();
  }
}

async function cmdStart(): Promise<void> {
  const running = await daemonHealth();
  if (running) {
    console.log(`braind already running (pid ${running.pid})`);
    return;
  }
  requireDatabase();
  const db = openBrain();
  db.close();

  const logs = join(brainHome(), "logs");
  mkdirSync(logs, { recursive: true });
  const logFd = openSync(join(logs, "braind.log"), "a", 0o600);
  const child = spawn(process.execPath, [join(import.meta.dir, "braind.ts")], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      BRAIN_HOME: brainHome(),
      ...(flag("ingest-every") ? { BRAIN_INGEST_EVERY_SECONDS: flag("ingest-every")! } : {}),
    },
  });
  child.unref();

  for (let attempt = 0; attempt < 100; attempt += 1) {
    await Bun.sleep(100);
    const health = await daemonHealth();
    if (health) {
      if (has("json")) {
        console.log(JSON.stringify(health, null, 2));
      } else {
        console.log(`braind started (pid ${health.pid})`);
        console.log(`socket      ${socketPath()}`);
        console.log(`schema      v${health.schema}`);
        console.log(`spool       ${health.spool?.replayed ?? 0} replayed, ${health.spool?.errors?.length ?? 0} errors`);
      }
      return;
    }
  }
  throw new Error(`daemon did not start; see ${join(logs, "braind.log")}`);
}

async function cmdStop(): Promise<void> {
  const health = await daemonHealth();
  if (!health) {
    const pidPath = join(brainHome(), "braind.pid");
    if (existsSync(pidPath)) {
      const pid = Number(readFileSync(pidPath, "utf8").trim());
      if (Number.isFinite(pid) && pidAlive(pid)) {
        console.error(`socket is unresponsive but pid ${pid} is alive; refusing to clean up`);
        process.exit(1);
      }
    }
    cleanupDaemonFiles();
    console.log("braind is not running");
    return;
  }
  const response = await daemonFetch("/v1/shutdown", { method: "POST" });
  if (!response || !response.ok) throw new Error("daemon refused shutdown");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await Bun.sleep(100);
    if (!(await daemonHealth())) {
      console.log(`braind stopped (pid ${health.pid})`);
      return;
    }
  }
  throw new Error(`daemon pid ${health.pid} did not stop`);
}

async function cmdStatus(): Promise<void> {
  const health = await daemonHealth();
  if (!health) {
    if (has("json")) {
      console.log(JSON.stringify({ running: false }, null, 2));
    } else {
      console.log("braind is not running");
    }
    return;
  }
  if (has("json")) {
    console.log(JSON.stringify({ running: true, ...health }, null, 2));
    return;
  }
  console.log(`braind      running (pid ${health.pid})`);
  console.log(`socket      ${socketPath()}`);
  console.log(`schema      v${health.schema}`);
  console.log(`uptime      ${(health.uptimeMs / 1000).toFixed(1)}s`);
  console.log(`traces      ${health.counts?.traces ?? "?"}`);
  console.log(`fts rows    ${health.counts?.fts ?? "?"}`);
  console.log(`pending     ${health.counts?.pending ?? "?"}`);
  console.log(`spool       ${health.spool?.replayed ?? 0} replayed, ${health.spool?.errors?.length ?? 0} errors`);
  if (health.ingest?.everySeconds > 0) {
    const last = health.ingest.lastAt ? `${health.ingest.lastAdded ?? 0} added at ${when(health.ingest.lastAt)}` : "not yet";
    console.log(`ingest      every ${health.ingest.everySeconds}s · ${last}`);
    if (health.ingest.lastError) console.log(`            last error: ${health.ingest.lastError}`);
  }
}

function cmdConsolidate(): void {
  const dryRun = has("dry-run");
  const db = dryRun ? openRead() : openBrain();
  try {
    const vault = dryRun ? openVault(brainHome()) : initVault(brainHome());
    const report = consolidateDedupe(db, vault, { dryRun });
    if (jsonOut(report)) return;
    console.log(`run         ${report.runId ?? "(dry run)"}`);
    console.log(`engrams     ${report.engrams} active`);
    console.log(`groups      ${report.groups} duplicate claim group(s)`);
    console.log(`merged      ${report.merged} group(s), ${report.retired} engram(s) superseded`);
    console.log(`evidence    ${report.evidenceMoved} link(s) moved`);
    console.log(`errors      ${report.errors}`);
    if (report.dryRun) console.log("dry run     nothing written");
    if (report.samples.length > 0) {
      console.log("samples");
      for (const sample of report.samples) {
        console.log(`  ${sample.canonical} <- ${sample.merged.join(", ")}`);
        console.log(`    ${sample.claim}`);
      }
    }
  } finally {
    db.close();
  }
}

async function cmdExtract(): Promise<void> {
  const rules = has("rules");
  const llm = has("llm");
  if (rules === llm) {
    console.error(
      "usage: brain extract --rules|--llm [--limit N] [--batch N] [--model M] [--trace ID] [--thread REF] [--dry-run] [--force] [--json]",
    );
    process.exit(1);
  }
  const traceId = flag("trace");
  const threadRef = flag("thread");
  const db = openBrain();
  try {
    if (!has("dry-run")) initVault(brainHome());
    const vault = has("dry-run") ? null : openVault();
    const dryRun = has("dry-run");
    const force = has("force");
    if (rules) {
      const report = extractRules(db, vault, {
        limit: flag("limit") ? Number(flag("limit")) : 50,
        traceId,
        threadId: threadRef ? resolveThread(db, threadRef) : null,
        dryRun,
        force,
      });
      if (jsonOut(report)) return;
      console.log(`run         ${report.runId ?? "(dry run)"}`);
      console.log(`traces      ${report.traces}`);
      console.log(`claims      ${report.claims}`);
      console.log(`engrams     ${report.created} created, ${report.linked} already known`);
      console.log(`errors      ${report.errors}`);
      if (report.dryRun) console.log("dry run     nothing written");
      if (report.samples.length > 0) {
        console.log("samples");
        for (const sample of report.samples) console.log(`  ${sample.traceId}  ${sample.claim}`);
      }
      return;
    }

    const report = await extractLlm(db, vault, {
      limit: flag("limit") ? Number(flag("limit")) : 40,
      batchSize: flag("batch") ? Number(flag("batch")) : 8,
      model: flag("model"),
      traceId,
      threadId: threadRef ? resolveThread(db, threadRef) : null,
      dryRun,
      force,
    });
    if (jsonOut(report)) return;
    console.log(`run         ${report.runId ?? "(dry run)"}`);
    console.log(`model       ${report.model ?? "(none yet)"}`);
    console.log(`traces      ${report.traces} in ${report.batches} batch(es)`);
    console.log(`facts       ${report.facts}`);
    console.log(
      `engrams     ${report.created} created, ${report.linked} already known, ${report.disputed} disputed`,
    );
    console.log(`questions   ${report.questions} new`);
    console.log(`errors      ${report.errors}`);
    if (report.dryRun) console.log("dry run     nothing written");
    if (report.samples.length > 0) {
      console.log("samples");
      for (const sample of report.samples) console.log(`  ${sample.traceId}  ${sample.claim}`);
    }
  } finally {
    db.close();
  }
}

function cmdHelp(): void {
  console.log(`brain — local-first agent memory

usage:
  brain init
  brain start [--ingest-every SECONDS] [--json]
  brain stop
  brain status [--json]
  brain import plugin --db PATH [--dry-run]
  brain import opencode [--db PATH] [--source-id KEY] [--limit N] [--dry-run] [--no-legacy] [--attachments none|safe|all] [--allow-root PATH]... [--json]
  brain ingest opencode [--db PATH] [--source-id KEY] [--dry-run] [--no-legacy] [--attachments none|safe|all] [--allow-root PATH]... [--json]
  brain stats [--json]
  brain search <query> [--kind all|engram|trace] [--limit N] [--json]
  brain read <id or thread slug> [--json]
  brain context [--thread REF] [--limit N] [--budget CHARS] [--json]
  brain doctor
  brain backup --out <path>

  brain add <claim> [--kind K] [--thread REF] [--confidence N] [--evidence TRACE]... [--json]
  brain engram list [--status S|all] [--kind K] [--origin O] [--limit N] [--json]
  brain engram retract <id> [--by REPLACEMENT] [--json]
  brain engram restore <id> [--json]
  brain extract --rules|--llm [--limit N] [--batch N] [--model M] [--trace ID] [--thread REF] [--dry-run] [--force] [--json]
  brain consolidate [--dry-run] [--json]
  brain entity add <name> [--type T] [--summary S] [--alias A]... [--new] [--json]
  brain entity list [--type T] [--status S|all] [--limit N] [--json]
  brain entity show <ref> [--json]
  brain entity alias <ref> <alias> [--source S] [--json]
  brain entity merge <source> <target> [--json]
  brain entity unmerge <ref> [--json]
  brain entity link <ref> <engram-id> [--as subject|object] [--json]
  brain entity scan [ref] [--limit N] [--json]
  brain entity candidates [--type T] [--min-score N] [--limit N] [--json]
  brain entity accept <candidate-id> [--winner ENTITY] [--json]
  brain entity reject <candidate-id> [--reason TEXT] [--json]
  brain core [--section S] [--json]
  brain core add <content> --section S [--label NAME] [--pinned] [--evidence ENGRAM]... [--json]
  brain core promote <engram-id> [--section S] [--label NAME] [--pinned] [--json]
  brain core sync [--apply] [--min-confidence N] [--json]
  brain core retract <id> [--by REPLACEMENT] [--json]
  brain core restore <id> [--json]
  brain thread new <title> [--slug S] [--goal G] [--next A] [--status S] [--parent REF] [--json]
  brain thread list [--status S] [--limit N] [--json]
  brain thread show <ref> [--depth N] [--json]
  brain thread set <ref> [--status S] [--next A] [--outcome O] [--reason R] [--json]
  brain thread link <ref> <produced|depends_on|about|supersedes> <target-id>
  brain thread adopt <ref> <engram-id>... | --query TEXT [--limit N]
  brain decision add <statement> [--thread REF] [--rationale R] [--alternative A]... [--evidence TRACE]... [--json]
  brain decision list [--thread REF] [--status S] [--json]
  brain decision reverse <id> [--by REPLACEMENT]
  brain brief [--thread REF] [--limit N] [--json]
  brain review [--kind all|candidates|questions|disputes] [--limit N] [--json]
  brain mcp
  brain serve
  brain index-vectors
  brain mcp-config [--write] [--force] [--json]
  brain unit [--install] [--force] [--ingest-every N] [--json]
  brain question list [--status open|answered|all] [--limit N] [--json]
  brain question answer <id> <text> [--promote] [--claim TEXT] [--json]
  brain question dismiss <id> [--reason TEXT] [--json]
  brain reindex [--check] [--force] [--json]
  brain sync [--message TEXT] [--json]

environment:
  BRAIN_HOME   default ~/.brain

import captures the whole source and rescans attachments; ingest only
captures sessions changed since the last sync watermark for the source id.`);
}

switch (command) {
  case "init":
    cmdInit();
    break;
  case "start":
    await cmdStart();
    break;
  case "stop":
    await cmdStop();
    break;
  case "status":
    await cmdStatus();
    break;
  case "import":
    if (positionals()[0] === "plugin") {
      importPlugin();
      break;
    }
    if (positionals()[0] !== "opencode") {
      console.error("usage: brain import opencode [--db PATH]");
      process.exit(1);
    }
    await cmdImport(false);
    break;
  case "ingest":
    if (positionals()[0] !== "opencode") {
      console.error("usage: brain ingest opencode [--db PATH]");
      process.exit(1);
    }
    await cmdImport(true);
    break;
  case "stats":
    cmdStats();
    break;
  case "search":
    await cmdSearch();
    break;
  case "read":
    cmdRead();
    break;
  case "context":
    cmdContext();
    break;
  case "doctor":
    cmdDoctor();
    break;
  case "backup":
    cmdBackup();
    break;
  case "add":
    await cmdAdd();
    break;
  case "extract":
    await cmdExtract();
    break;
  case "consolidate":
    cmdConsolidate();
    break;
  case "engram":
    cmdEngram();
    break;
  case "index-vectors": {
    const db = openRead();
    try {
      await indexVectors(db);
      console.log("Vector cache ready");
    } finally {
      db.close();
    }
    break;
  }
  case "serve":
    (await import("./remote.js")).serveRemote();
    break;
  case "mcp":
    await runMcp();
    break;
  case "mcp-config":
    cmdMcpConfig();
    break;
  case "unit":
    cmdUnit();
    break;
  case "entity":
    cmdEntity();
    break;
  case "core":
    cmdCore();
    break;
  case "thread":
    cmdThread();
    break;
  case "decision":
    cmdDecision();
    break;
  case "brief":
    cmdBrief();
    break;
  case "review":
    cmdReview();
    break;
  case "question":
    cmdQuestion();
    break;
  case "reindex":
    cmdReindex();
    break;
  case "sync":
    cmdSync();
    break;
  default:
    cmdHelp();
}
