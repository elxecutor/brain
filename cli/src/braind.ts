#!/usr/bin/env bun
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  activeSpoolPath,
  addEngram,
  appendSpool,
  brainHome,
  clip,
  dbPath,
  finalizeSpool,
  ingestOpencode,
  initVault,
  MAX_ASSISTANT,
  MAX_TOOL,
  openBrain,
  openVault,
  replaySpool,
  schemaVersion,
  upsertTrace,
  type BrainDb,
  type ReplayResult,
  type TraceInput,
} from "brain-core";

const home = brainHome();
const socket = join(home, "braind.sock");
const pidFile = join(home, "braind.pid");
const lockFile = join(home, "braind.lock");
const startedAt = Date.now();
const ingestEverySeconds = Math.max(0, Number(process.env.BRAIN_INGEST_EVERY_SECONDS ?? 0) || 0);

function fail(message: string): never {
  console.error(`braind: ${message}`);
  process.exit(1);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(): void {
  mkdirSync(home, { recursive: true });
  try {
    writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 });
    return;
  } catch {
    const pid = Number(readFileSync(lockFile, "utf8").trim());
    if (Number.isFinite(pid) && pid > 0 && alive(pid)) fail(`already running as pid ${pid}`);
    try {
      unlinkSync(lockFile);
    } catch {
      // Another process may have cleaned it up.
    }
    writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 });
  }
}

function cleanup(): void {
  for (const path of [socket, pidFile, lockFile]) {
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  }
}

acquireLock();
mkdirSync(home, { recursive: true, mode: 0o700 });
if (existsSync(socket)) {
  try {
    unlinkSync(socket);
  } catch {
    // Best effort.
  }
}
writeFileSync(pidFile, String(process.pid), { mode: 0o600 });

const db: BrainDb = openBrain(home);
const activeSpool = activeSpoolPath(home);
initVault(home);
const vault = openVault(home);

function ensureSource(trace: TraceInput): void {
  db.prepare(
    `INSERT INTO source (id, kind, host, external_id, project, started_at, imported_at, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(
    trace.sourceId,
    "opencode",
    "opencode",
    trace.sourceId,
    null,
    trace.startedAt,
    Date.now(),
    JSON.stringify({ label: "daemon capture" }),
  );
}

function applyTrace(trace: TraceInput): string {
  ensureSource(trace);
  const limit = trace.kind === "tool" ? MAX_TOOL : MAX_ASSISTANT;
  const assistant = trace.assistantText ? clip(trace.assistantText, limit) : null;
  return upsertTrace(db, {
    ...trace,
    assistantText: assistant?.text ?? trace.assistantText ?? null,
  });
}

let replay: ReplayResult = { files: [], replayed: 0, errors: [] };
try {
  replay = replaySpool(home, (record) => {
    applyTrace(record.trace);
  });
} catch (error) {
  console.error(`braind: spool replay failed: ${error instanceof Error ? error.message : String(error)}`);
}

function counts(): { traces: number; fts: number; pending: number } {
  return {
    traces: (db.prepare("SELECT COUNT(*) AS n FROM trace").get() as { n: number }).n,
    fts: (db.prepare("SELECT COUNT(*) AS n FROM trace_fts").get() as { n: number }).n,
    pending: (
      db.prepare("SELECT COUNT(*) AS n FROM trace WHERE extraction = 'pending'").get() as { n: number }
    ).n,
  };
}

const ingestState = {
  everySeconds: ingestEverySeconds,
  runs: 0,
  lastAt: null as number | null,
  lastAdded: null as number | null,
  lastError: null as string | null,
};
let ingestBusy = false;

function periodicIngest(): void {
  if (ingestBusy || shuttingDown) return;
  ingestBusy = true;
  try {
    const sourcePath = process.env.BRAIN_SOURCE_DB ?? join(homedir(), ".local/share/opencode/opencode.db");
    if (!existsSync(sourcePath)) {
      ingestState.lastError = `source not found: ${sourcePath}`;
      return;
    }
    const before = counts().traces;
    ingestOpencode(db, {
      sourcePath,
      sourceKey: process.env.BRAIN_SOURCE_KEY ?? "opencode",
      includeLegacy: true,
      attachments: "safe",
      allowRoots: [],
    });
    const after = counts().traces;
    ingestState.runs += 1;
    ingestState.lastAt = Date.now();
    ingestState.lastAdded = after - before;
    ingestState.lastError = null;
  } catch (error) {
    ingestState.lastError = error instanceof Error ? error.message : String(error);
  } finally {
    ingestBusy = false;
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bad(message: string, status = 400): Response {
  return json({ ok: false, error: message }, status);
}

function validateTrace(value: unknown): TraceInput {
  if (!value || typeof value !== "object") throw new Error("trace must be an object");
  const input = value as Record<string, unknown>;
  const text = (key: string): string => {
    const field = input[key];
    if (typeof field !== "string" || field.trim().length === 0) throw new Error(`${key} is required`);
    return field;
  };
  const startedAt = input.startedAt;
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) throw new Error("startedAt is required");
  const kind = typeof input.kind === "string" ? input.kind : "conversation";
  if (!["conversation", "tool", "system", "attachment", "imported"].includes(kind)) {
    throw new Error(`unsupported kind: ${kind}`);
  }
  return {
    sourceId: text("sourceId"),
    sessionId: text("sessionId"),
    externalId: text("externalId"),
    userText: typeof input.userText === "string" ? input.userText : "",
    assistantText: typeof input.assistantText === "string" ? input.assistantText : null,
    startedAt,
    completedAt: typeof input.completedAt === "number" ? input.completedAt : null,
    seq: typeof input.seq === "number" ? input.seq : null,
    modelProvider: typeof input.modelProvider === "string" ? input.modelProvider : null,
    modelId: typeof input.modelId === "string" ? input.modelId : null,
    kind: kind as TraceInput["kind"],
  };
}

let shuttingDown = false;
function shutdown(reason: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`braind: shutting down (${reason})`);
  try {
    finalizeSpool(activeSpool);
  } catch (error) {
    console.error(`braind: spool finalize failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    db.close();
  } catch {
    // Already closed.
  }
  cleanup();
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

const server = Bun.serve({
  unix: socket,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/v1/health") {
        return json({
          ok: true,
          pid: process.pid,
          home,
          database: dbPath(home),
          schema: schemaVersion(db),
          uptimeMs: Date.now() - startedAt,
          counts: counts(),
          ingest: ingestState,
          spool: {
            files: replay.files.length,
            replayed: replay.replayed,
            errors: replay.errors,
          },
        });
      }

      if (req.method === "POST" && url.pathname === "/v1/capture") {
        const body = (await req.json()) as { trace?: unknown };
        const trace = validateTrace(body.trace ?? body);
        appendSpool(home, { v: 1, at: Date.now(), trace }, activeSpool);
        const id = applyTrace(trace);
        return json({ ok: true, id, spooled: true });
      }

      if (req.method === "POST" && url.pathname === "/v1/ingest") {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const sourcePath =
          typeof body.sourcePath === "string"
            ? body.sourcePath
            : join(homedir(), ".local/share/opencode/opencode.db");
        if (!existsSync(sourcePath)) return bad(`source not found: ${sourcePath}`);
        const before = counts();
        const report = ingestOpencode(db, {
          sourcePath,
          sourceKey: typeof body.sourceKey === "string" ? body.sourceKey : "opencode",
          includeLegacy: body.includeLegacy !== false,
          attachments: (body.attachments as "none" | "safe" | "all" | undefined) ?? "safe",
          allowRoots: Array.isArray(body.allowRoots) ? (body.allowRoots as string[]) : [],
          limit: typeof body.limit === "number" ? body.limit : undefined,
        });
        const after = counts();
        return json({
          ...report,
          addedConversations: after.traces - before.traces,
          addedTotal: after.traces - before.traces,
          dryRun: false,
        });
      }

      if (req.method === "POST" && url.pathname === "/v1/engram") {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const claim = typeof body.claim === "string" ? body.claim.trim() : "";
        if (!claim) return bad("claim is required");
        const evidence = Array.isArray(body.evidence)
          ? body.evidence.filter((value): value is string => typeof value === "string")
          : [];
        const result = addEngram(
          db,
          {
            claim,
            kind: typeof body.kind === "string" ? body.kind : "fact",
            subjectId: typeof body.subjectId === "string" ? body.subjectId : null,
            predicate: typeof body.predicate === "string" ? body.predicate : null,
            objectText: typeof body.objectText === "string" ? body.objectText : null,
            confidence: typeof body.confidence === "number" ? body.confidence : undefined,
            origin: typeof body.origin === "string" ? body.origin : undefined,
            polarity: typeof body.polarity === "string" ? body.polarity : undefined,
            status: typeof body.status === "string" ? body.status : undefined,
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            evidence,
          },
          vault,
        );
        return json({ ok: true, ...result });
      }

      if (req.method === "POST" && url.pathname === "/v1/shutdown") {
        setTimeout(() => shutdown("api"), 20);
        return json({ ok: true, stopping: true });
      }

      return bad(`unknown route: ${req.method} ${url.pathname}`, 404);
    } catch (error) {
      return bad(error instanceof Error ? error.message : String(error), 500);
    }
  },
});

try {
  chmodSync(socket, 0o600);
} catch (error) {
  console.error(`braind: socket chmod failed: ${error instanceof Error ? error.message : String(error)}`);
}

console.log(
  JSON.stringify({
    event: "listening",
    pid: process.pid,
    socket,
    schema: schemaVersion(db),
    spoolReplayed: replay.replayed,
    spoolErrors: replay.errors.length,
    ingestEverySeconds,
  }),
);

if (ingestEverySeconds > 0) {
  setInterval(periodicIngest, ingestEverySeconds * 1000);
  console.log(JSON.stringify({ event: "ingest-scheduled", everySeconds: ingestEverySeconds }));
}
