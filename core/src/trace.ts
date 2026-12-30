import { digest, shortId } from "./ids.js";
import type { BrainDb } from "./db.js";

export const MAX_ASSISTANT = 8 * 1024 * 1024;
export const MAX_TOOL = 4 * 1024 * 1024;

export interface TraceInput {
  sourceId: string;
  sessionId: string;
  externalId: string;
  userText: string;
  assistantText?: string | null;
  startedAt: number;
  completedAt?: number | null;
  seq?: number | null;
  modelProvider?: string | null;
  modelId?: string | null;
  kind?: "conversation" | "tool" | "system" | "attachment" | "imported";
}

export function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return {
    text: `${text.slice(0, max)}\n…[truncated ${text.length - max} of ${text.length} chars]`,
    truncated: true,
  };
}

const UPSERT = `
INSERT INTO trace (
  id, source_id, seq, external_id, session_id, role, user_text, assistant_text,
  model_provider, model_id, started_at, completed_at, content_hash, kind, extraction,
  assistant_chars, truncated
) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  user_text = excluded.user_text,
  assistant_text = CASE
    WHEN excluded.assistant_text IS NULL OR excluded.assistant_text = '' THEN trace.assistant_text
    ELSE excluded.assistant_text
  END,
  completed_at = COALESCE(excluded.completed_at, trace.completed_at),
  model_provider = COALESCE(excluded.model_provider, trace.model_provider),
  model_id = COALESCE(excluded.model_id, trace.model_id),
  seq = COALESCE(excluded.seq, trace.seq),
  content_hash = excluded.content_hash,
  assistant_chars = MAX(COALESCE(excluded.assistant_chars, 0), COALESCE(trace.assistant_chars, 0)),
  truncated = CASE WHEN excluded.assistant_text IS NOT NULL AND excluded.assistant_text IS NOT trace.assistant_text THEN excluded.truncated ELSE trace.truncated END,
  extraction = CASE
    WHEN trace.kind = 'conversation' AND trace.content_hash IS NOT excluded.content_hash THEN 'pending'
    ELSE trace.extraction
  END
`;

export function upsertTrace(db: BrainDb, input: TraceInput, onConflict?: () => void): string {
  const externalId = input.externalId?.trim();
  if (!externalId) throw new Error("trace externalId is required");

  const id = shortId("trc", input.sourceId, externalId);
  const existing = db
    .prepare("SELECT source_id, external_id, assistant_text FROM trace WHERE id = ?")
    .get(id) as { source_id: string; external_id: string; assistant_text: string | null } | undefined;
  if (existing && (existing.source_id !== input.sourceId || existing.external_id !== externalId)) {
    throw new Error(`trace id collision on ${id}: ${existing.source_id}/${existing.external_id}`);
  }

  const kind = input.kind ?? "conversation";
  const rawAssistant = input.assistantText || null;
  const shorter = Boolean(rawAssistant && existing?.assistant_text && rawAssistant.length < existing.assistant_text.length);
  if (shorter && rawAssistant !== existing?.assistant_text) onConflict?.();
  const assistant = shorter ? existing!.assistant_text : rawAssistant;

  db.prepare(UPSERT).run(
    id,
    input.sourceId,
    input.seq ?? null,
    externalId,
    input.sessionId,
    input.userText,
    assistant,
    input.modelProvider ?? null,
    input.modelId ?? null,
    input.startedAt,
    input.completedAt ?? null,
    digest(input.userText, assistant ?? existing?.assistant_text ?? ""),
    kind,
    kind === "conversation" ? "pending" : "skipped",
    rawAssistant?.length ?? null,
    0,
  );

  return id;
}

export interface StatsReport {
  sources: number;
  traces: number;
  sessions: number;
  bytes: number;
  pending: number;
  truncated: number;
  firstAt: number | null;
  lastAt: number | null;
  byKind: Array<{ kind: string; count: number; bytes: number }>;
  sizeBytes: number;
  schemaVersion: string;
}

export function stats(db: BrainDb, sizeBytes: number, version: string): StatsReport {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS traces,
              COUNT(DISTINCT session_id) AS sessions,
              COALESCE(SUM(LENGTH(user_text) + COALESCE(LENGTH(assistant_text), 0)), 0) AS bytes,
              COALESCE(SUM(truncated), 0) AS truncated,
              MIN(started_at) AS firstAt,
              MAX(started_at) AS lastAt
         FROM trace`,
    )
    .get() as {
    traces: number;
    sessions: number;
    bytes: number;
    truncated: number;
    firstAt: number | null;
    lastAt: number | null;
  };

  const sources = db.prepare("SELECT COUNT(*) AS c FROM source").get() as { c: number };
  const pending = db
    .prepare("SELECT COUNT(*) AS c FROM trace WHERE extraction = 'pending'")
    .get() as { c: number };

  const byKind = db
    .prepare(
      `SELECT kind,
              COUNT(*) AS count,
              COALESCE(SUM(LENGTH(user_text) + COALESCE(LENGTH(assistant_text), 0)), 0) AS bytes
         FROM trace GROUP BY kind ORDER BY count DESC`,
    )
    .all() as Array<{ kind: string; count: number; bytes: number }>;

  return {
    sources: sources.c,
    traces: totals.traces,
    sessions: totals.sessions,
    bytes: totals.bytes,
    pending: pending.c,
    truncated: totals.truncated,
    firstAt: totals.firstAt,
    lastAt: totals.lastAt,
    byKind,
    sizeBytes,
    schemaVersion: version,
  };
}

const functionWords = new Set([
  "a an the what which where when who whom how whose why",
  "did does do is are was were have has had be been being would should could can will",
  "of to for in at on from with about as by and or if that this these those",
  "it its their his her he she they them you your my i me",
].join(" ").split(" "));

function prefix(term: string): string {
  if (!/^[a-z]{4,}$/.test(term)) return term;
  return term.replace(/^([a-z]{3,})ies$/, "$1")
    .replace(/^([a-z]{3,}?)(?:ing|ed|es|s)$/, "$1")
    .replace(/^([a-z]{4,})e$/, "$1");
}

export function contentTerms(query: string): string[] {
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const content = tokens.filter(word => !functionWords.has(word));
  return [...new Set((content.length ? content : tokens).map(prefix))];
}

export function termClause(term: string): string {
  return `"${term}"${/^[a-z]{3,}$/.test(term) ? "*" : ""}`;
}

export function ftsMatchExpression(query: string, partial = false): string {
  if (partial) {
    return contentTerms(query).map(termClause).join(" OR ") || '""';
  }
  const terms = query
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean)
    .map((term) => `"${term.replace(/"/g, '""')}"`);
  return terms.length === 0 ? '""' : terms.join(" AND ");
}

const SNIPPET = "snippet(trace_fts, %d, '[', ']', '…', 12)";

export function searchTraces(
  db: BrainDb,
  query: string,
  limit = 10,
  partial = false,
): Array<{ id: string; kind: string; started_at: number; snippet: string; score: number }> {
  return db
    .query(
      `SELECT t.id, t.kind, t.started_at, bm25(trace_fts) AS score,
              CASE WHEN ${SNIPPET.replace("%d", "0")} LIKE '%[%'
                   THEN ${SNIPPET.replace("%d", "0")}
                   ELSE ${SNIPPET.replace("%d", "1")} END AS snippet
         FROM trace_fts
         JOIN trace t ON t.rowid = trace_fts.rowid
        WHERE trace_fts MATCH ?
        ORDER BY rank, t.started_at DESC, t.rowid DESC
        LIMIT ?`,
    )
    .all(ftsMatchExpression(query, partial), limit) as Array<{
    id: string;
    kind: string;
    started_at: number;
    snippet: string;
    score: number;
  }>;
}

export function traceIntegrity(db: BrainDb): {
  quickCheck: string;
  traces: number;
  ftsRows: number;
  orphanSources: number;
  pendingOlderThanDay: number;
} {
  const check = db.prepare("PRAGMA quick_check").get() as Record<string, string>;
  const traces = (db.prepare("SELECT COUNT(*) AS c FROM trace").get() as { c: number }).c;
  const ftsRows = (db.prepare("SELECT COUNT(*) AS c FROM trace_fts").get() as { c: number }).c;
  const orphanSources = (
    db.prepare("SELECT COUNT(*) AS c FROM trace WHERE source_id NOT IN (SELECT id FROM source)").get() as {
      c: number;
    }
  ).c;
  const pendingOlderThanDay = (
    db
      .prepare(
        "SELECT COUNT(*) AS c FROM trace WHERE extraction = 'pending' AND started_at < ?",
      )
      .get(Date.now() - 24 * 3600 * 1000) as { c: number }
  ).c;
  return {
    quickCheck: Object.values(check)[0] ?? "unknown",
    traces,
    ftsRows,
    orphanSources,
    pendingOlderThanDay,
  };
}
