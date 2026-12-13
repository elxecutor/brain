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
}

export function searchEngrams(db: BrainDb, query: string, limit = 10): MemoryHit[] {
  try {
    const rows = db
      .prepare(
        `SELECT e.id, e.kind, e.claim, e.created_at, bm25(engram_fts) AS score
           FROM engram_fts
           JOIN engram e ON e.rowid = engram_fts.rowid
          WHERE engram_fts MATCH ?
          ORDER BY rank
          LIMIT ?`,
      )
      .all(ftsMatchExpression(query), limit) as Array<{
      id: string;
      kind: string;
      claim: string;
      created_at: number;
      score: number;
    }>;
    return rows.map((row) => ({
      type: "engram",
      id: row.id,
      kind: row.kind,
      snippet: row.claim,
      at: row.created_at,
      score: row.score,
    }));
  } catch {
    return [];
  }
}

export function searchMemory(
  db: BrainDb,
  query: string,
  options: { kind?: SearchKind; limit?: number } = {},
): MemoryHit[] {
  const kind = options.kind ?? "all";
  const limit = options.limit ?? 10;
  const hits: MemoryHit[] = [];
  if (kind === "all" || kind === "engram") hits.push(...searchEngrams(db, query, limit));
  if (kind === "all" || kind === "trace") {
    for (const row of searchTraces(db, query, limit)) {
      hits.push({
        type: "trace",
        id: row.id,
        kind: row.kind,
        snippet: row.snippet,
        at: row.started_at,
        score: 0,
      });
    }
  }
  return hits;
}
