import type { BrainDb } from "./db.js";
import type { MemoryHit } from "./search.js";

export interface Edge {
  relation: string;
  id: string;
}

export function neighbors(db: BrainDb, id: string, limit = 20): Edge[] {
  const rows = db.query(`
    SELECT 'replaced_by' relation, superseded_by id FROM engram WHERE id=$id AND superseded_by IS NOT NULL
    UNION ALL SELECT 'replaces', id FROM engram WHERE superseded_by=$id
    UNION ALL SELECT 'evidence', trace_id FROM engram_evidence WHERE engram_id=$id
    UNION ALL SELECT 'supports', engram_id FROM engram_evidence WHERE trace_id=$id
    UNION ALL SELECT 'subject', subject_id FROM engram WHERE id=$id AND subject_id IS NOT NULL
    UNION ALL SELECT 'object', object_id FROM engram WHERE id=$id AND object_id IS NOT NULL
    UNION ALL SELECT 'about', id FROM engram WHERE rowid IN (
      SELECT rowid FROM engram WHERE subject_id=$id AND status='active'
      UNION SELECT rowid FROM engram WHERE object_id=$id AND status='active'
    )
    UNION ALL SELECT 'thread', thread_id FROM engram WHERE id=$id AND thread_id IS NOT NULL
    UNION ALL SELECT 'contains', id FROM engram WHERE thread_id=$id AND status='active'
    UNION ALL SELECT relation, target_id FROM thread_link WHERE thread_id=$id
    UNION ALL SELECT 'backlink:' || relation, thread_id FROM thread_link WHERE target_id=$id
    UNION ALL SELECT 'decision', id FROM decision WHERE engram_id=$id
    UNION ALL SELECT 'claim', engram_id FROM decision WHERE id=$id
    UNION ALL SELECT 'core', core_id FROM core_link WHERE target=$id
    UNION ALL SELECT kind, target FROM core_link WHERE core_id=$id
    UNION ALL SELECT kind, right_id FROM entity_link WHERE left_id=$id
    UNION ALL SELECT 'backlink:' || kind, left_id FROM entity_link WHERE right_id=$id
    LIMIT $limit`).all({ $id: id, $limit: limit });
  return rows as Edge[];
}

export function traverse(db: BrainDb, root: string, depth = 2, limit = 30) {
  if (!root || !Number.isInteger(depth) || depth < 1 || depth > 3 ||
      !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("invalid graph request");
  const seen = new Set([root]);
  const queue = [{ id: root, level: 0 }];
  const edges: (Edge & { from: string; depth: number })[] = [];
  for (const node of queue) {
    if (node.level >= depth) continue;
    for (const edge of neighbors(db, node.id, limit)) {
      if (seen.has(edge.id)) continue;
      seen.add(edge.id);
      edges.push({ ...edge, from: node.id, depth: node.level + 1 });
      if (edges.length >= limit) return edges;
      queue.push({ id: edge.id, level: node.level + 1 });
    }
  }
  return edges;
}

export function resolveHits(db: BrainDb, hits: MemoryHit[], history: boolean): MemoryHit[] {
  const result = new Map<string, MemoryHit>();
  const claim = db.query(`SELECT id, status, superseded_by, claim, created_at, confidence, kind,
    valid_from, valid_to FROM engram WHERE id=?`);
  const evidence = db.query("SELECT DISTINCT trace_id FROM engram_evidence WHERE engram_id=? LIMIT 5");
  const sources = db.query(`SELECT e.id, e.status FROM engram_evidence v
    JOIN engram e ON e.id=v.engram_id WHERE v.trace_id=?`);
  for (const hit of hits) {
    let id = hit.id;
    if (hit.type === "trace") {
      const links = history ? [] : sources.all(id) as {id: string; status: string}[];
      if (history || !links.length) {
        result.set(id, { ...hit, evidence: [id] });
        continue;
      }
      if (links.some(link => link.status === "active")) {
        if (hit.kind !== "imported") result.set(id, { ...hit, evidence: [id] });
        continue;
      }
      id = links[0].id;
    }
    const seen = new Set<string>();
    while (id && !seen.has(id) && seen.size < 16) {
      seen.add(id);
      const row = claim.get(id) as {
        id: string; status: string; superseded_by: string; claim: string;
        created_at: number; confidence: number; kind: string; valid_from: number | null; valid_to: number | null;
      } | null;
      if (!row) break;
      if (row.status !== "active") {
        id = row.superseded_by;
        continue;
      }
      if ((row.valid_from !== null && row.valid_from > Date.now()) ||
          (row.valid_to !== null && row.valid_to <= Date.now())) break;
      const score = hit.score * (0.9 + 0.1 * Math.max(0, Math.min(1, row.confidence)));
      if ((result.get(id)?.score ?? -1) < score) {
        result.set(id, {
          id, type: "engram", kind: row.kind, snippet: id === hit.id ? hit.snippet : row.claim, at: row.created_at, score,
          evidence: (evidence.all(id) as {trace_id: string}[]).map(e => e.trace_id),
          ...(id === hit.id ? {} : { via: hit.id }),
        });
      }
      break;
    }
  }
  return [...result.values()].sort((a, b) => b.score - a.score);
}
