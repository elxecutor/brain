import type { BrainDb } from "./db.js";
import { loadFeedback, type Feedback } from "./retrieval-store.js";
import { vectorCandidates, type Embed } from "./vector-index.js";
import { searchMemory, type MemoryHit, type SearchKind } from "./search.js";
import { resolveHits } from "./relations.js";
import { ftsMatchExpression } from "./trace.js";
import { rerank } from "./rerank.js";

export { indexVectors } from "./vector-index.js";

const CANDIDATE_MULTIPLIER = 3;
const RRF_OFFSET = 60;
const FEEDBACK_HALF_LIFE_MS = 24 * 60 * 60 * 1000;
const USEFUL_BOOST = 0.25;
const IRRELEVANT_PENALTY = -0.5;

type Candidate = Omit<MemoryHit, "score">;

interface SearchOptions {
  kind?: SearchKind;
  limit?: number;
  embed?: Embed;
  feedback?: Feedback;
}

function textCandidates(db: BrainDb, query: string, kind: SearchKind, depth: number): Candidate[][] {
  let matches = searchMemory(db, query, { kind, limit: depth });
  if (!matches.length && /\s/.test(query.trim())) {
    matches = searchMemory(db, query, { kind, limit: depth, partial: true });
  }
  if (!["all", "trace", "engram"].includes(kind)) throw new Error("invalid search kind");
  if (kind === "trace") return [matches];

  const superseded = db.query(`SELECT 'engram' AS type, e.id, e.kind, e.claim AS snippet, e.created_at AS at
      FROM engram_fts JOIN engram e ON e.rowid=engram_fts.rowid
      WHERE engram_fts MATCH ? AND e.superseded_by IS NOT NULL
      ORDER BY rank LIMIT ?`).all(ftsMatchExpression(query), depth) as Candidate[];
  const aliases = db.query(`SELECT DISTINCT 'engram' AS type, e.id, e.kind, e.claim AS snippet, e.created_at AS at
      FROM entity n JOIN engram e ON n.id=e.subject_id OR n.id=e.object_id
      WHERE n.status='active' AND e.status='active' AND
      (lower(n.canonical_name)=lower(?) OR EXISTS (SELECT 1 FROM entity_alias a
      WHERE a.entity_id=n.id AND lower(a.alias)=lower(?))) ORDER BY at DESC LIMIT ?`)
    .all(query.trim(), query.trim(), depth) as Candidate[];
  return [matches, superseded, aliases];
}

function fuseRanks(lists: Candidate[][]): MemoryHit[] {
  const ranked = new Map<string, MemoryHit>();
  for (const list of lists) {
    list.forEach((hit, index) => {
      const rank = index + 1;
      const score = (ranked.get(hit.id)?.score ?? 0) + 1 / (RRF_OFFSET + rank);
      ranked.set(hit.id, { ...hit, score });
    });
  }
  return [...ranked.values()];
}

function applyFeedback(hits: MemoryHit[], feedback?: Feedback): MemoryHit[] {
  if (!feedback?.size) return hits;
  for (const hit of hits) {
    const vote = feedback.get(hit.id);
    if (!vote) continue;
    const age = Math.max(0, Date.now() - vote.at);
    const weight = vote.useful ? USEFUL_BOOST : IRRELEVANT_PENALTY;
    hit.score *= 1 + weight * Math.pow(0.5, age / FEEDBACK_HALF_LIFE_MS);
  }
  return hits.sort((a, b) => b.score - a.score);
}

export async function hybridSearch(db: BrainDb, query: string, options: SearchOptions = {}): Promise<MemoryHit[]> {
  const { kind = "all", limit = 10, embed } = options;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid search limit");
  if (!query.trim()) return [];
  const depth = limit * CANDIDATE_MULTIPLIER;
  const lists = textCandidates(db, query, kind, depth);
  lists.push(await vectorCandidates(db, query, kind, depth, embed));
  const resolved = resolveHits(db, fuseRanks(lists), kind === "trace");
  const ordered = embed ? resolved : await rerank(query, resolved);
  const feedback = options.feedback ?? (embed ? undefined : await loadFeedback().catch(() => undefined));
  return applyFeedback(ordered, feedback).slice(0, limit);
}
