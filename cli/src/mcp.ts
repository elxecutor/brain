import { existsSync } from "node:fs";
import { once } from "node:events";
import { daemonPost, socketPath } from "./daemon-client.js";
import {
  addEngram,
  brainHome,
  buildBriefing,
  entityAliases,
  entityEngrams,
  findEntity,
  findThread,
  getEngram,
  initVault,
  listThreads,
  openBrain,
  openVault,
  hybridSearch,
  traverse,
  type BrainDb,
  recordFeedback,
  type SearchKind,
} from "brain-core";

const SERVER = { name: "brain", version: "0.0.2" };
const PROTOCOL = "2024-11-05";
const STDIO_PROTOCOLS = new Set([PROTOCOL, "2025-03-26", "2025-06-18"]);
const MAX_FRAME_BYTES = 1024 * 1024;
const DRAIN_TIMEOUT_MS = 30_000;

interface RpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "memory_search",
    description: "Search memory with evidence IDs. Use engram for current claims, trace for historical text that may be outdated, or all for both. Use memory_read for the full source.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Semantic and full-text query." },
        kind: { type: "string", enum: ["all", "engram", "trace"], default: "all" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_context",
    description: "Return the session-start briefing: freshness, threads, decisions, engrams, core, and open questions.",
    inputSchema: {
      type: "object",
      properties: {
        thread: { type: "string", description: "Optional thread id or slug to focus." },
        query: { type: "string", description: "Include matching current claims and citations." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 5 },
      },
    },
  },
  {
    name: "memory_read",
    description: "Read one engram, trace, thread, or decision by id (thread slug also accepted).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "memory_thread",
    description: "List working threads with status, next action, and recent decisions.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "blocked", "dormant", "paused", "completed", "abandoned", "all"], default: "active" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
    },
  },
  {
    name: "memory_entity",
    description: "Look up a person, project, organisation, or place by id, canonical name, or alias.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Entity id, canonical name, or alias." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["ref"],
    },
  },
  {
    name: "memory_add",
    description: "Store a durable, self-contained claim with evidence. Goes through the daemon when it is running.",
    inputSchema: {
      type: "object",
      properties: {
        claim: { type: "string", description: "Self-contained sentence; no unresolved pronouns." },
        kind: { type: "string", default: "fact" },
        predicate: { type: "string" },
        objectText: { type: "string" },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        evidence: { type: "array", items: { type: "string" } },
        threadId: { type: "string" },
      },
      required: ["claim"],
    },
  },
  {
    name: "memory_feedback",
    description: "Persist a usefulness vote for a claim without editing its text.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, useful: { type: "boolean" } },
      required: ["id", "useful"],
    },
  },
  {
    name: "memory_graph",
    description: "Follow evidence, corrections, entities and backlinks by exact record ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        depth: { type: "integer", minimum: 1, maximum: 3 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["id"],
    },
  },
];

let readDb: BrainDb | null = null;

function reader(): BrainDb {
  if (!readDb) readDb = openBrain(brainHome(), { readonly: true });
  return readDb;
}

async function callDaemon(body: unknown): Promise<Record<string, unknown> | null> {
  if (!existsSync(socketPath())) return null;
  const response = await daemonPost("/v1/engram", body);
  // A rejected or ambiguous write must never be retried by a second writer.
  if (!response) return null;
  if (!response.ok) throw new Error(`Daemon refused add (HTTP ${response.status})`);
  const result = await response.json() as Record<string, unknown>;
  if (result?.ok !== true || typeof result.id !== "string") throw new Error("Invalid daemon write response");
  return result;
}

function text(value: unknown): { type: "text"; text: string } {
  return { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) };
}

function formatWhen(at: number | null): string {
  if (!at) return "";
  return new Date(at).toISOString().replace("T", " ").slice(0, 16);
}

async function search(args: Record<string, unknown>): Promise<string> {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) throw new Error("query is required");
  const kind = (typeof args.kind === "string" ? args.kind : "all") as SearchKind;
  const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, args.limit)) : 10;
  const hits = await hybridSearch(reader(), query, { kind, limit });
  if (hits.length === 0) return `no results for ${JSON.stringify(query)}`;
  return hits
    .map((hit) => {
      const at = hit.at ? `${formatWhen(hit.at)}  ` : "";
      const source = hit.type === "engram" ? ` evidence: ${hit.evidence?.join(", ")}` : " historical";
      return `${at}[${hit.type}/${hit.kind}] ${hit.id}${source}${hit.via ? ` corrected from ${hit.via}` : ""}\n  ${hit.snippet}`;
    })
    .join("\n");
}

function context(args: Record<string, unknown>): string {
  const db = reader();
  const thread = typeof args.thread === "string" ? args.thread : undefined;
  const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, args.limit)) : 5;
  const brief = db.transaction(() => buildBriefing(db, { threadRef: thread, limit }))();
  const lines: string[] = [];
  lines.push(`briefing ${formatWhen(brief.generatedAt)}`);
  if (brief.focus) lines.push(`focus   ${brief.focus.slug}  ${brief.focus.title}`);
  lines.push(
    `fresh   last trace ${formatWhen(brief.freshness.lastTraceAt)} · ` +
      `${brief.freshness.pendingExtraction} pending · ${brief.freshness.openQuestions} questions`,
  );
  for (const row of brief.threads) {
    lines.push(`thread  ${row.slug} [${row.status}] ${row.title}${row.nextAction ? ` · next: ${row.nextAction}` : ""}`);
  }
  for (const row of brief.decisions) {
    lines.push(`decision ${row.id} ${row.statement}${row.rationale ? ` · because ${row.rationale}` : ""}`);
  }
  for (const row of brief.engrams) lines.push(`engram  ${row.id} [${row.kind}] ${row.claim}`);
  for (const row of brief.core) lines.push(`core    ${row.section} · ${row.content}`);
  for (const row of brief.questions) lines.push(`question ${row.question}`);
  return lines.join("\n");
}

function read(args: Record<string, unknown>): string {
  const id = typeof args.id === "string" ? args.id : "";
  if (!id) throw new Error("id is required");
  const db = reader();
  if (id.startsWith("eng_")) {
    const engram = getEngram(db, id);
    if (!engram) throw new Error(`unknown engram: ${id}`);
    return [
      `${engram.id}  [${engram.kind}/${engram.status}] confidence ${engram.confidence}`,
      engram.claim,
      engram.superseded_by ? `replaced by ${engram.superseded_by}` : "",
      engram.predicate ? `predicate ${engram.predicate}${engram.object_text ? ` → ${engram.object_text}` : ""}` : "",
      `evidence  ${engram.evidence.join(", ")}`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (id.startsWith("trc_")) {
    const row = db.prepare("SELECT * FROM trace WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`unknown trace: ${id}`);
    return [
      `${row.id}  ${row.kind}  ${formatWhen(Number(row.started_at))}`,
      String(row.user_text ?? ""),
      row.assistant_text ? `--- assistant ---\n${String(row.assistant_text)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  const thread = findThread(db, id);
  if (thread) {
    return [
      `${thread.id}  ${thread.slug}  [${thread.status}]`,
      thread.title,
      thread.goal ? `goal  ${thread.goal}` : "",
      thread.next_action ? `next  ${thread.next_action}` : "",
      thread.status_reason ? `why   ${thread.status_reason}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  const decision = db.prepare("SELECT * FROM decision WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (decision) {
    return [`${decision.id}  [${decision.status}]`, String(decision.statement)].join("\n");
  }
  throw new Error(`unknown id: ${id}`);
}

function threads(args: Record<string, unknown>): string {
  const db = reader();
  const status = typeof args.status === "string" ? args.status : "active";
  const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, args.limit)) : 10;
  const rows = listThreads(db, { status, limit });
  if (rows.length === 0) return `no ${status === "all" ? "" : `${status} `}threads`;
  const decisions = db.query(`SELECT statement FROM decision WHERE thread_id=? AND status='active'
    ORDER BY decided_at DESC LIMIT 2`);
  return rows
    .map((row) => {
      const lines = [`${row.id}  ${row.slug}  [${row.status}] ${row.title}`];
      if (row.goal) lines.push(`  goal  ${row.goal}`);
      if (row.next_action) lines.push(`  next  ${row.next_action}`);
      for (const decision of decisions.all(row.id) as { statement: string }[]) {
        lines.push(`  decision  ${decision.statement}`);
      }
      return lines.join("\n");
    })
    .join("\n");
}

function entity(args: Record<string, unknown>): string {
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  if (!ref) throw new Error("ref is required");
  const db = reader();
  const row = findEntity(db, ref);
  if (!row) throw new Error(`unknown entity: ${ref}`);
  const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, args.limit)) : 10;
  const lines = [`${row.id}  [${row.type}/${row.status}] ${row.canonical_name}`];
  if (row.summary) lines.push(`summary   ${row.summary}`);
  if (row.status === "merged" && row.merged_into) lines.push(`merged    into ${row.merged_into}`);
  const aliases = entityAliases(db, row.id);
  if (aliases.length > 0) lines.push(`aliases   ${aliases.join(", ")}`);
  if (row.mention_count > 0) lines.push(`mentions  ${row.mention_count}`);
  const engrams = entityEngrams(db, row.id, limit);
  for (const engram of engrams) {
    lines.push(`engram    [${String(engram.kind)}/${String(engram.status)}] ${String(engram.claim)}`);
  }
  return lines.join("\n");
}

async function add(args: Record<string, unknown>): Promise<string> {
  const claim = typeof args.claim === "string" ? args.claim.trim() : "";
  if (!claim) throw new Error("claim is required");
  if (args.confidence !== undefined && (typeof args.confidence !== "number" ||
      !Number.isFinite(args.confidence) || args.confidence < 0 || args.confidence > 1)) {
    throw new Error("confidence must be a number between 0 and 1");
  }
  if (args.evidence !== undefined && (!Array.isArray(args.evidence) ||
      !args.evidence.every(value => typeof value === "string" && value.trim()))) {
    throw new Error("evidence must be an array of trace IDs");
  }
  for (const field of ["kind", "predicate", "objectText", "threadId"]) {
    if (args[field] !== undefined && typeof args[field] !== "string") throw new Error(`${field} must be a string`);
  }
  const payload = {
    claim,
    kind: typeof args.kind === "string" ? args.kind : "fact",
    predicate: typeof args.predicate === "string" ? args.predicate : null,
    objectText: typeof args.objectText === "string" ? args.objectText : null,
    confidence: typeof args.confidence === "number" ? args.confidence : undefined,
    threadId: typeof args.threadId === "string" ? args.threadId : null,
    evidence: args.evidence ?? [],
  };
  const viaDaemon = await callDaemon(payload);
  if (viaDaemon) {
    return `${viaDaemon.created ? "created" : "exists"} ${viaDaemon.id} (daemon)`;
  }
  const home = brainHome();
  initVault(home);
  const db = openBrain(home);
  try {
    const result = addEngram(db, payload, openVault(home));
    return `${result.created ? "created" : "exists"} ${result.id}`;
  } finally {
    db.close();
  }
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  switch (name) {
    case "memory_feedback": {
      if (typeof args.id !== "string" || typeof args.useful !== "boolean" ||
          !getEngram(reader(), args.id)) throw new Error("expected a known engram id and boolean useful");
      await recordFeedback(args.id, args.useful);
      return "Ranking feedback saved.";
    }
    case "memory_graph":
      return JSON.stringify(traverse(reader(), String(args.id ?? ""), Number(args.depth ?? 2), Number(args.limit ?? 30)));
    case "memory_search":
      return search(args);
    case "memory_context": {
      const brief = context(args);
      if (typeof args.query !== "string" || !args.query.trim()) return brief;
      const matches = await search({ query: args.query, kind: "engram", limit: args.limit ?? 5 });
      return `${brief}\n\nRelevant claims (across threads):\n${matches}`;
    }
    case "memory_read":
      return read(args);
    case "memory_thread":
      return reader().transaction(() => threads(args))();
    case "memory_entity":
      return entity(args);
    case "memory_add":
      return add(args);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export async function handle(line: string, send: (value: unknown) => void = value => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}, remote = false, session?: { initialized: boolean }): Promise<void> {
  let request: RpcRequest;
  try {
    request = JSON.parse(line) as RpcRequest;
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (request?.jsonrpc !== "2.0" || typeof request.method !== "string" ||
      (request.id != null && typeof request.id !== "string" && typeof request.id !== "number")) {
    send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  // Only notifications may omit an ID. They must never invoke a tool.
  if (request.id == null) return;
  if (request.method === "notifications/initialized" || request.method === "notifications/cancelled") return;
  const id = request.id;
  const reply = (result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };
  const error = (code: number, message: string): void => {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };

  try {
    switch (request.method) {
      case "initialize": {
        const requested = request.params?.protocolVersion;
        if (requested !== undefined && typeof requested !== "string") {
          error(-32602, "protocolVersion must be a string");
          return;
        }
        if (session?.initialized) {
          error(-32600, "Already initialized");
          return;
        }
        if (session) session.initialized = true;
        const protocolVersion = remote ? "2025-06-18" :
          requested && STDIO_PROTOCOLS.has(requested) ? requested : PROTOCOL;
        reply({ protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: SERVER });
        return;
      }
      case "ping":
        reply({});
        return;
      case "tools/list":
        reply({ tools: TOOLS });
        return;
      case "resources/list":
        reply({
          resources: [
            {
              uri: "brain://briefing",
              name: "Brain briefing",
              description: "Session-start briefing: freshness, threads, decisions, engrams, and core.",
              mimeType: "text/markdown",
            },
          ],
        });
        return;
      case "resources/read": {
        const params = request.params ?? {};
        const uri = typeof params.uri === "string" ? params.uri : "";
        if (uri !== "brain://briefing") {
          error(-32602, `unknown resource: ${uri}`);
          return;
        }
        reply({ contents: [{ uri, mimeType: "text/markdown", text: context({}) }] });
        return;
      }
      case "tools/call": {
        const params = request.params ?? {};
        const name = typeof params.name === "string" ? params.name : "";
        if (!name || (params.arguments !== undefined &&
            (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments)))) {
          error(-32602, "Expected a tool name and an arguments object");
          return;
        }
        const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
        try {
          const output = await callTool(name, args);
          reply({ content: [text(output)] });
        } catch (toolError) {
          reply({
            content: [text(toolError instanceof Error ? toolError.message : String(toolError))],
            isError: true,
          });
        }
        return;
      }
      default:
        error(-32601, `method not found: ${request.method}`);
    }
  } catch (failure) {
    error(-32603, failure instanceof Error ? failure.message : String(failure));
  }
}

export async function runMcp(): Promise<void> {
  const session = { initialized: false };
  const input = Bun.stdin.stream().getReader();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void input.cancel().catch(() => {});
  };
  const disconnected = (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") process.exitCode = 1;
    stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.stdout.on("error", disconnected);
  async function write(value: unknown) {
    if (!process.stdout.write(`${JSON.stringify(value)}\n`)) {
      await once(process.stdout, "drain", { signal: AbortSignal.timeout(DRAIN_TIMEOUT_MS) });
    }
  }
  async function dispatch(line: string) {
    let reply: unknown;
    await handle(line, value => { reply = value; }, false, session);
    if (reply !== undefined) await write(reply);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  try {
    while (!stopping) {
      const { value: chunk, done } = await input.read();
      if (done) break;
      let start = 0;
      while (start < chunk.length && !stopping) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        const prior = bytes;
        bytes += end - start;
        if (bytes <= MAX_FRAME_BYTES) {
          buffer += decoder.decode(chunk.subarray(start, end), { stream: newline < 0 });
          if (newline >= 0 && buffer.trim()) await dispatch(buffer.trim());
        } else if (prior <= MAX_FRAME_BYTES) {
          decoder.decode();
          buffer = "";
          await write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request exceeds 1 MiB" } });
        }
        if (newline < 0) break;
        start = newline + 1;
        bytes = 0;
        buffer = "";
      }
    }
    const tail = (buffer + decoder.decode()).trim();
    if (!stopping && tail) await dispatch(tail);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
  } finally {
    stop();
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    process.stdout.off("error", disconnected);
    input.releaseLock();
    readDb?.close();
    readDb = null;
  }
}
