import type { BrainDb } from "./db.js";
import { ftsMatchExpression, searchTraces } from "./trace.js";

export type SearchKind = "all" | "engram" | "trace";

export interface MemoryHit {
  type: "engram" | "trace";
  id: string;
  kind: string;
  snippet: string;
  at: number | null;
  score: number;
  evidence?: string[];
  via?: string;
}

export function searchEngrams(db: BrainDb, query: string, limit = 10, partial = false): MemoryHit[] {
  return matchEngrams(db, ftsMatchExpression(query, partial), limit);
}

export function matchEngrams(db: BrainDb, expression: string, limit: number): MemoryHit[] {
  return db.query(
    `SELECT 'engram' AS type, e.id, e.kind, e.claim AS snippet, e.created_at AS at, bm25(engram_fts) AS score
       FROM engram_fts
       JOIN engram e ON e.rowid = engram_fts.rowid
      WHERE engram_fts MATCH ? AND e.status = 'active'
      ORDER BY rank, e.created_at DESC, e.rowid DESC
      LIMIT ?`,
  ).all(expression, limit) as MemoryHit[];
}

export function searchMemory(
  db: BrainDb,
  query: string,
  options: { kind?: SearchKind; limit?: number; partial?: boolean } = {},
): MemoryHit[] {
  const kind = options.kind ?? "all";
  const limit = options.limit ?? 10;
  const hits: MemoryHit[] = [];
  if (kind === "all" || kind === "engram") hits.push(...searchEngrams(db, query, limit, options.partial));
  if (kind === "all" || kind === "trace") {
    for (const row of searchTraces(db, query, limit, options.partial)) {
      hits.push({
        type: "trace",
        id: row.id,
        kind: row.kind,
        snippet: row.snippet,
        at: row.started_at,
        score: row.score,
      });
    }
  }
  return hits.sort((a, b) => a.score - b.score).slice(0, limit);
}
