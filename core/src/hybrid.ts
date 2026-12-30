import type { BrainDb } from "./db.js";
import { loadFeedback, type Feedback } from "./retrieval-store.js";
import { vectorCandidates, type Embed } from "./vector-index.js";
import { matchEngrams, searchMemory, type MemoryHit, type SearchKind } from "./search.js";
import { resolveHits } from "./relations.js";
import { contentTerms, ftsMatchExpression, termClause } from "./trace.js";
import { rerank } from "./rerank.js";
import { normalizeEntity } from "./entities.js";
import { datedRevision, identifierPair, matchesSpeaker, passageFallback, promotePassages, replacementPair, supportingTurn, topicRevision } from "./query-evidence.js";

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
    const priority = complete.length ? complete : linkedClaims(db, clauses) ??
      namedEvidence(db, query, terms, names);
    if (priority) {
      const ids = new Set(priority.map(hit => hit.id));
      const rest = matches.filter(hit => !ids.has(hit.id));
      return [...priority, ...rankPartial(rest, terms)].slice(0, limit);
    }
  }
  return rankPartial(matches, terms);
}

// A rare name may be the only literal link between a paraphrase and a
// long source. Search a small, unambiguous neighborhood before truncation.
function namedEvidence(db: BrainDb, query: string, terms: string[], names: Map<string, string>) {
  // A sentence-initial word can be the subject. Bound expansion to rare names.
  if (!names.size || names.size > 4) return;
  const groups = terms.filter(term => names.has(term)).map(subject => {
    const local = matchEngrams(db, `"${names.get(subject)}"`, 17);
    // Prefer an interior proper name; the leading word may just start a sentence.
    const cost = local.length + (query.startsWith(names.get(subject)!) ? 16 : 0);
    return { subject, local, cost };
  }).filter(group => group.local.length && group.local.length <= 16)
    .sort((a, b) => a.cost - b.cost);
  if (!groups.length || groups[0].cost === groups[1]?.cost) return;
  const { subject, local } = groups[0];
  const others = terms.filter(term => term !== subject && term.length >= 3);
  const revision = datedRevision(query, local);
  if (revision) return [revision.preferred];
  const pair = identifierPair(db, local, others);
  if (pair) return pair;
  // With multiple named participants, a passage about just one of them
  // must not override the combined ranking without an explicit link.
  if (terms.filter(term => names.has(term) && !query.startsWith(names.get(term)!)).length > 1) return;
  const coverage = (text: string) => {
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return others.filter(term => words.some(word => word.startsWith(term))).length;
  };
  // Require the name and the supporting terms in the same context window.
  // A long document mentioning them in unrelated sections is poor evidence.
  const passages = local.filter(hit => {
    if (hit.snippet.length <= 512) return false;
    const name = new RegExp(`\\b${names.get(subject)}\\b`, "gi");
    for (const match of hit.snippet.matchAll(name)) {
      const window = hit.snippet.slice(Math.max(0, match.index - 160), match.index + 160);
      if (coverage(window) >= 2) return true;
    }
    return false;
  });
  if (passages.length) return passages;

  // Follow a distinctive proper name only if the other end independently
  // matches multiple query terms. Avoid expanding common or ambiguous names.
  if (others.length < 3) return;
  const links = local.flatMap(anchor => {
    const phrases = anchor.snippet.match(/\b[A-Z][a-zA-Z]+(?:[ \t]+(?:&[ \t]+)?[A-Z][a-zA-Z]+){1,3}\b/g) ?? [];
    return phrases.filter(name => !name.toLowerCase().includes(subject)).map(name => ({ anchor, name }));
  });
  if (links.length > 4) return;
  const pairs: MemoryHit[][] = [];
  for (const { anchor, name } of links) {
    const related = matchEngrams(db, `"${name}"`, 4);
    if (related.length === 4) continue;
    for (const hit of related) {
      if (hit.id === anchor.id) continue;
      const words = hit.snippet.toLowerCase().match(/[a-z]+/g) ?? [];
      const overlap = others.filter(term => words.some(word =>
        word.startsWith(term) || (term.length >= 6 && word.startsWith(term.slice(0, 5)))));
      if (overlap.length >= 2 && coverage(hit.snippet) > 0) pairs.push([hit, anchor]);
    }
  }
  if (pairs.length === 1) return pairs[0];
}

// Only omit an explicitly named earlier document for a current-state query.
// Require a unique matching label and shared subject; never change stored status.
function currentEvidence(query: string, hits: MemoryHit[], limit: number) {
  const replacement = replacementPair(query, hits) ?? topicRevision(query, hits);
  if (replacement) {
    return [replacement.preferred, ...hits.filter(hit =>
      hit !== replacement.preferred && hit !== replacement.retired)];
  }
  const revision = datedRevision(query, hits);
  if (revision?.retired && hits.slice(0, limit).includes(revision.preferred)) {
    return hits.filter(hit => hit !== revision.retired);
  }
  if (!/\b(?:now|current|currently|latest)\b/i.test(query) ||
      /\b(?:history|historical|previous|original|before|old|earlier|compare|superseded|obsolete|changed)\b/i.test(query)) return hits;
  const terms = new Set(contentTerms(query));
  const outdated = new Set<string>();
  for (const update of hits.slice(0, limit)) {
    if (update.type !== "engram") continue;
    const ref = update.snippet.match(/\bsupersed(?:es|ing)\s+(?:the\s+)?([\w-]+(?: +[\w-]+){0,3}):\s*([^.!?\n]+)/i);
    let label: string;
    let topic: string[];
    if (ref) {
      label = `${ref[1].toLowerCase()}:`;
      topic = contentTerms(ref[2]).slice(0, 3);
      if (topic.length < 3 || !terms.has(topic[0])) continue;
    } else {
      const correction = update.snippet.match(/\bcorrection for ([^.!?\n]{3,80})[.!?]/i);
      if (!correction) continue;
      const retired = update.snippet.match(/(?:^|[.!?]\s+)(?:the )?([\w-]+(?: +[\w-]+){1,3}) is obsolete\b/i);
      if (!retired) continue;
      label = `${retired[1].toLowerCase()} for `;
      topic = contentTerms(correction[1]);
      if (topic.length < 2 || !topic.every(term => terms.has(term))) continue;
    }
    const prior = hits.filter(hit => {
      if (hit.type !== "engram" || hit.id === update.id) return false;
      const text = hit.snippet.toLowerCase();
      const at = text.indexOf(label);
      if (at < 0 || at > 32 || !/^(?:[\w-]+\d+\s+)?$/.test(text.slice(0, at))) return false;
      const words = contentTerms(text.slice(at + label.length).split(/[.!?\n]/, 1)[0]);
      if (!ref && words.length !== topic.length) return false;
      return topic.every((term, i) => term === words[i]);
    });
    if (prior.length === 1) outdated.add(prior[0].id);
  }
  return hits.filter(hit => !outdated.has(hit.id));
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
  const signatures = new Map<MemoryHit, string>();
  for (const hit of matches) {
    const words = hit.snippet.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const matched = terms.filter(term => words.some(word => word.startsWith(term)));
    const coverage = matched.length;
    // Only treat short notes as interchangeable on lexical evidence. Longer
    // conversations can mention the same terms in different speakers' turns.
    if (coverage >= 2 && words.length <= 32 && hit.type === "engram") signatures.set(hit, matched.join(" "));
    hit.score *= 1 + coverage * COVERAGE_WEIGHT;
    // A textual correction is a ranking hint only. Preserve older evidence.
    if (terms.includes("current") && coverage >= terms.length - 1 &&
        /\bcorrection\b[^.!?]*[.!?].*\b(?:obsolete|superseded|replaced)\b/is.test(hit.snippet)) {
      hit.score *= 2;
    }
  }
  matches.sort((a, b) => a.score - b.score);
  // Let vector similarity break near-ties caused by document length alone.
  const signature = signatures.get(matches[0]);
  if (signature) {
    const tied = matches.filter(hit => signatures.get(hit) === signature);
    if (tied.length === 2 && tied[1].score <= tied[0].score * 0.85) {
      tied[1].score = tied[0].score;
      matches.sort((a, b) => a.score - b.score);
    }
  }
  return matches;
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
    const ranked = fuseRanks(lists, vectors);
    promotePassages(query, vectors, ranked, FIRST_RANK_SCORE);
    const spoken = new Map<string, MemoryHit>();
    for (const hit of ranked) {
      if (hit.type === "engram" && matchesSpeaker(query, hit.snippet)) {
        hit.score *= 1.5;
        spoken.set(hit.id, hit);
      }
    }
    // Rank turns within the named speaker's results so references by
    // other participants don't crowd out their own supporting statements.
    let speakerRank = 0;
    for (const vector of vectors) {
      const turn = spoken.get(vector.id);
      if (turn) turn.score += VECTOR_WEIGHT * FIRST_RANK_SCORE / ++speakerRank;
    }
    const hits = resolveHits(db, ranked, kind === "trace");
    const linked = spoken.size && limit >= 2 && hits.length >= limit && hits[0].type === "engram"
      ? identifierPair(db, [hits[0]], contentTerms(query), query) : undefined;
    const partner = linked?.find(hit => !hits.slice(0, limit).some(other => other.id === hit.id));
    const fallback = limit >= 3 && hits.length >= limit && !spoken.size
      ? passageFallback(db, query, vectors) : undefined;
    const support = partner ?? fallback;
    const extra = support && !hits.slice(0, limit).some(hit => hit.id === support.id)
      ? { ...support, score: hits[limit - 2].score }
      : !linked && spoken.size > 0 && supportingTurn(db, query, hits, limit);
    if (extra) {
      const [valid] = resolveHits(db, [extra], false);
      if (valid && support && valid.id === support.id) {
        valid.score = (hits[limit - 2].score + hits[limit - 1].score) / 2;
      }
      if (valid && valid.score >= hits[limit - 1].score) {
        const old = hits.findIndex(hit => hit.id === valid.id);
        if (old >= 0) hits.splice(old, 1);
        hits.splice(limit - 1, 0, valid);
        hits.sort((a, b) => b.score - a.score);
      }
    }
    return hits;
  })();
  const ordered = embed ? resolved : await rerank(query, resolved);
  const feedback = options.feedback ?? (embed ? undefined : await loadFeedback().catch(() => undefined));
  const ranked = applyFeedback(ordered, feedback);
  return (kind === "trace" ? ranked : currentEvidence(query, ranked, limit)).slice(0, limit);
}
