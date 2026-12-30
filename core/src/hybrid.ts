import type { BrainDb } from "./db.js";
import { loadFeedback, type Feedback } from "./retrieval-store.js";
import { vectorCandidates, type Embed } from "./vector-index.js";
import { matchEngrams, searchMemory, type MemoryHit, type SearchKind } from "./search.js";
import { resolveHits } from "./relations.js";
import { contentTerms, ftsMatchExpression, termClause } from "./trace.js";
import { rerank } from "./rerank.js";
import { normalizeEntity } from "./entities.js";

export { indexVectors } from "./vector-index.js";

const CANDIDATE_MULTIPLIER = 3;
const RRF_OFFSET = 60;
const FIRST_RANK_SCORE = 1 / (RRF_OFFSET + 1);
const VECTOR_WEIGHT = 0.45;
const FEEDBACK_HALF_LIFE_MS = 24 * 60 * 60 * 1000;
const USEFUL_BOOST = 0.25;
const IRRELEVANT_PENALTY = -0.5;
const COVERAGE_WEIGHT = 0.45;

type Candidate = Omit<MemoryHit, "score"> & { score?: number };

interface SearchOptions {
  kind?: SearchKind;
  limit?: number;
  embed?: Embed;
  feedback?: Feedback;
}

function keywordMatches(db: BrainDb, query: string, kind: SearchKind, limit: number): MemoryHit[] {
  const exact = searchMemory(db, query, { kind, limit });
  if (exact.length || !/\s/.test(query.trim())) return exact;

  const matches = searchMemory(db, query, { kind, limit, partial: true });
  const terms = contentTerms(query);
  if (kind !== "trace" && terms.length >= 3 && terms.length <= 16) {
    // BM25 length normalization can remove a long document before coverage
    // scoring. Retrieve full content-term matches separately from the OR list.
    // Keep proper names exact: prefix expansion can conflate distinct entities.
    const names = new Map<string, string>();
    for (const [name] of query.matchAll(/\b[A-Z][a-zA-Z]{2,}\b/g)) {
      names.set(contentTerms(name)[0], name);
    }
    const clauses = terms.map(term => names.has(term) ? `"${names.get(term)}"` : termClause(term));
    const complete = matchEngrams(db, clauses.join(" AND "), limit);
    const priority = complete.length ? complete : linkedClaims(db, clauses);
    if (priority) {
      const ids = new Set(priority.map(hit => hit.id));
      const rest = matches.filter(hit => !ids.has(hit.id));
      return [...priority, ...rankPartial(rest, terms)].slice(0, limit);
    }
  }
  return rankPartial(matches, terms);
}

// A query can describe a subject at the end and ask for an attribute at
// the start. Follow one explicit "is <name>" only when a second claim
// repeats the full name and matches at least two of the other terms.
function linkedClaims(db: BrainDb, clauses: string[]) {
  if (clauses.length < 5) return;
  // Require a named subject and a unique bridge. Limit extra FTS probes.
  const start = clauses.findIndex((term, i) => i >= 2 && /^"[A-Z]/.test(term));
  if (start < 0 || clauses.length - start < 2) return;
  const anchors = matchEngrams(db, clauses.slice(start).join(" AND "), 5);
  if (anchors.length === 5) return;
  const bridges = anchors.flatMap(anchor => {
    const name = anchor.snippet.match(/\b(?:is|was|by)\s+(\p{Lu}[\p{L}\p{N}-]+(?:\s+\p{Lu}[\p{L}\p{N}-]+){1,3})\b/u)?.[1];
    return name ? [{ anchor, name }] : [];
  });
  if (bridges.length === 1) {
    const { anchor, name } = bridges[0];
    const connector = /^"(?:reach|serv|connect|link|cover|support)"\*?$/i.test(clauses[start - 1]);
    const attributes = clauses.slice(0, connector ? start - 1 : start);
    if (attributes.length < 2) return;
    const related = matchEngrams(db, `"${name}" AND ${attributes.join(" AND ")}`, 2);
    if (related.length === 1 && related[0].id !== anchor.id) return [anchor, related[0]];
  }
}

function rankPartial(matches: MemoryHit[], terms: string[]) {
  for (const hit of matches) {
    const words = hit.snippet.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const coverage = terms.filter(term => words.some(word => word.startsWith(term))).length;
    hit.score *= 1 + coverage * COVERAGE_WEIGHT;
    // A textual correction is a ranking hint only. Preserve older evidence.
    if (terms.includes("current") && coverage >= terms.length - 1 &&
        /\bcorrection\b[^.!?]*[.!?].*\b(?:obsolete|superseded|replaced)\b/is.test(hit.snippet)) {
      hit.score *= 2;
    }
  }
  return matches.sort((a, b) => a.score - b.score);
}

function textCandidates(db: BrainDb, query: string, kind: SearchKind, depth: number): Candidate[][] {
  const matches = keywordMatches(db, query, kind, depth);
  if (kind === "trace") return [matches];

  const superseded = db.query(`SELECT 'engram' AS type, e.id, e.kind, e.claim AS snippet, e.created_at AS at
      FROM engram_fts JOIN engram e ON e.rowid=engram_fts.rowid
      WHERE engram_fts MATCH ? AND e.superseded_by IS NOT NULL
      ORDER BY bm25(engram_fts), e.rowid LIMIT ?`).all(ftsMatchExpression(query), depth) as Candidate[];
  return [matches, superseded, aliasMatches(db, normalizeEntity(query), depth)];
}

function aliasMatches(db: BrainDb, name: string, depth: number): Candidate[] {
  // Avoid materializing the linked-record union for ordinary free-text queries.
  if (!db.query(`SELECT 1 FROM entity WHERE status='active' AND normalized=?
    UNION ALL SELECT 1 FROM entity_alias WHERE normalized=? LIMIT 1`).get(name, name)) return [];
  return db.query(`WITH names AS MATERIALIZED (
      SELECT id FROM entity WHERE status='active' AND normalized=?
      UNION SELECT a.entity_id FROM entity_alias a JOIN entity n ON n.id=a.entity_id
      WHERE n.status='active' AND a.normalized=?
    ), linked AS (
      SELECT e.rowid AS ref FROM names n CROSS JOIN engram e
      WHERE e.subject_id=n.id AND e.status='active'
      UNION
      SELECT e.rowid AS ref FROM names n CROSS JOIN engram e
      WHERE e.object_id=n.id AND e.status='active'
    )
    SELECT 'engram' AS type, e.id, e.kind, e.claim AS snippet, e.created_at AS at
    FROM linked CROSS JOIN engram e WHERE e.rowid=linked.ref
    ORDER BY at DESC, e.rowid DESC LIMIT ?`).all(name, name, depth) as Candidate[];
}

function fuseRanks(lists: Candidate[][], vectors: MemoryHit[]): MemoryHit[] {
  const ranked = new Map<string, MemoryHit>();
  for (const list of lists) {
    let rank = 1;
    list.forEach((hit, index) => {
      // Equal lexical relevance should let semantic evidence decide the order.
      if (!vectors.length || hit.score === undefined || hit.score !== list[index - 1]?.score) {
        rank = index + 1;
      }
      const contribution = vectors.length ? FIRST_RANK_SCORE / rank : 1 / (RRF_OFFSET + rank);
      const score = (ranked.get(hit.id)?.score ?? 0) + contribution;
      ranked.set(hit.id, { ...hit, score });
    });
  }
  const weight = ranked.size ? VECTOR_WEIGHT : 1;
  vectors.forEach((hit, index) => {
    const prior = ranked.get(hit.id);
    const contribution = weight * FIRST_RANK_SCORE / (index + 1);
    ranked.set(hit.id, { ...(prior ?? hit), score: (prior?.score ?? 0) + contribution });
  });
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
  if (!["all", "trace", "engram"].includes(kind)) throw new Error("invalid search kind");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid search limit");
  if (!query.trim()) return [];
  const depth = limit * CANDIDATE_MULTIPLIER;
  // Finish inference before opening the read snapshot so text, status and evidence agree.
  const vectors = await vectorCandidates(db, query, kind, depth, embed);
  const resolved = db.transaction(() => {
    const lists = textCandidates(db, query, kind, depth);
    return resolveHits(db, fuseRanks(lists, vectors), kind === "trace");
  })();
  const ordered = embed ? resolved : await rerank(query, resolved);
  const feedback = options.feedback ?? (embed ? undefined : await loadFeedback().catch(() => undefined));
  return applyFeedback(ordered, feedback).slice(0, limit);
}
