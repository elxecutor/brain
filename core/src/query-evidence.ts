import type { BrainDb } from "./db.js";
import { matchEngrams, type MemoryHit } from "./search.js";
import { contentTerms, termClause } from "./trace.js";

function overlap(text: string, terms: string[]) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return terms.filter(term => words.some(word => word.startsWith(term)));
}

// Find a prior version by the explicitly replaced phrase and shared subject.
// A reused account number alone is insufficient to identify either version.
export function replacementPair(query: string, hits: MemoryHit[]) {
  const historical = /\b(?:before|original|initial|formerly|previous|first)\b/i.test(query);
  const current = /\b(?:now|new|current|latest|today|these days|after\s+(?:\d{4}|[a-z]+ \d{4}))\b/i.test(query);
  if (historical === current || /\b(?:compare|both|history|difference)\b/i.test(query)) return;
  const terms = contentTerms(query).filter(term => /^\p{L}{3,}$/u.test(term));
  const pairs: { preferred: MemoryHit; retired?: MemoryHit }[] = [];
  for (const update of hits) {
    if (update.type !== "engram") continue;
    const ref = update.snippet.match(/(?:^|[.!?;:]\s+)(?:the )?([\p{L}-]+(?: +[\p{L}-]+){1,4}) (?:was |is |has been )?replaced by\b/iu);
    if (!ref || /\b(?:not|never|may|might|if|unless)\b/i.test(ref[1])) continue;
    const phrase = ref[1].toLowerCase();
    const header = update.snippet.slice(0, ref.index);
    // A shared date is not evidence of a shared subject.
    const subject = overlap(header.replace(/\b\p{L}+\s+\d{4}\b/gu, ""), terms);
    if (!subject.length) continue;
    const codes = header.match(/\b[A-Z]{1,8}[-_]?\d{2,12}\b/g) ?? [];
    const prior = hits.filter(hit => hit.type === "engram" && hit.id !== update.id &&
      hit.snippet.toLowerCase().includes(phrase) && overlap(hit.snippet, subject).length > 0 &&
      codes.every(code => new RegExp(`\\b${code}\\b`).test(hit.snippet)));
    if (prior.length !== 1) continue;
    // The question must also concern this change, not another entitlement.
    const attributes = terms.filter(term => !subject.includes(term));
    if (!overlap(update.snippet.slice(ref.index), attributes).length &&
        !overlap(prior[0].snippet, attributes).length) continue;
    pairs.push(historical ? { preferred: prior[0] } : { preferred: update, retired: prior[0] });
  }
  if (pairs.length === 1) return pairs[0];
}

// A dated document can describe the retired topic instead of naming a
// version. Require an exact shared heading and a unique older topic match.
export function topicRevision(query: string, hits: MemoryHit[]) {
  if (/\b(?:compare|history|changes|difference|both)\b/i.test(query)) return;
  const years: string[] = query.match(/\b(?:19|20)\d{2}\b/g) ?? [];
  if (years.length > 1) return;
  const terms = contentTerms(query);
  const documents = hits.flatMap(hit => {
    if (hit.type !== "engram") return [];
    const header = hit.snippet.match(/\b((?:19|20)\d{2})\b[^.!?\n]{0,64}[/|:]\s*([^.!?\n]{3,80})[.!?]\s+/);
    if (!header || !overlap(header[2], terms).length) return [];
    return [{ hit, year: header[1], title: header[2].toLowerCase(), body: hit.snippet.slice(header.index! + header[0].length) }];
  });
  const pairs = [];
  for (const update of documents) {
    const ref = update.body.match(/^(?:replaced|superseded) ([^.!?\n]{3,100})[.!?]/i);
    if (!ref) continue;
    const topic = contentTerms(ref[1]).filter(t => t.length >= 4);
    const prior = documents.filter(d => d.title === update.title && d.year < update.year &&
      overlap(d.body, topic).length >= 2);
    if (prior.length !== 1 || (years.length && years[0] < prior[0].year)) continue;
    const attributes = terms.filter(t => t.length >= 3 && !update.title.includes(t) && !years.includes(t));
    if (documents.some(d => d.title === update.title && d !== update && d !== prior[0] &&
        overlap(d.body, attributes).some(t => !overlap(update.body + " " + prior[0].body, [t]).length))) continue;
    if (!overlap(update.hit.snippet, attributes).length && !overlap(prior[0].body, attributes).length) continue;
    if (years.length ? years[0] < update.year : /\b(?:old|before|previous|original|back when)\b/i.test(query)) {
      pairs.push({ preferred: prior[0].hit });
    } else if (years.length || /\b(?:now|current|latest|after)\b/i.test(query)) {
      pairs.push({ preferred: update.hit, retired: prior[0].hit });
    }
  }
  if (pairs.length === 1) return pairs[0];
}

// Short results may crowd every passage of a longer source out of both
// lists. Probe only recurring query terms with a small document neighborhood.
export function passageFallback(db: BrainDb, query: string, vectors: MemoryHit[]) {
  const sample = vectors.filter(hit => hit.type === "engram").slice(0, 10);
  if (sample.length < 3) return;
  const terms = contentTerms(query).filter(t => t.length >= 4);
  if (terms.length < 3 || terms.length > 16) return;
  const counts = new Map<string, number>();
  for (const hit of sample) {
    for (const term of overlap(hit.snippet.slice(0, 2048), terms)) {
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }
  const leading = overlap(sample[0].snippet.slice(0, 2048), terms);
  const probes = [...counts].filter(([term, n]) => n >= 2 || leading.includes(term)).sort((a, b) => a[1] - b[1]);
  for (const [term] of probes.slice(0, 3)) {
    const local = matchEngrams(db, termClause(term), 17);
    if (local.length >= 17) continue;
    const long = local.filter(hit => hit.snippet.length >= 512 &&
      hit.snippet.slice(0, 16384).toLowerCase().split(term, 3).length === 3);
    if (long.length === 1) return long[0];
  }
}

// Recover dense matching passages from vector results even when BM25
// penalized the parent for length. Keep the normal ranking for broad matches.
export function promotePassages(query: string, vectors: MemoryHit[], ranked: MemoryHit[], firstScore: number) {
  const candidates = vectors.filter(hit => hit.type === "engram" && hit.snippet.length >= 512).slice(0, 12);
  if (!candidates.length) return;
  const terms = contentTerms(query).filter(term => term.length >= 3);
  if (terms.length < 3 || terms.length > 24) return;
  const matches = [];
  for (const hit of candidates) {
    const words = hit.snippet.slice(0, 16384).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    let best = 0;
    for (let i = 0; i < Math.min(words.length, 2048); i += 16) {
      const window = words.slice(i, i + 32);
      best = Math.max(best, terms.filter(term => window.some(word => word.startsWith(term))).length);
    }
    if (best >= 2) matches.push({ hit, best });
  }
  const leader = ranked.find(hit => hit.type === "engram");
  if (!matches.length || !leader) return;
  const coverage = overlap(leader.snippet.slice(0, 16384), terms).length;
  const top = leader.score;
  const semanticLeader = vectors.find(hit => hit.type === "engram");
  for (const { hit, best } of matches.sort((a, b) => b.best - a.best).slice(0, 2)) {
    const candidate = ranked.find(item => item.id === hit.id);
    if (!candidate || candidate === leader) continue;
    const stronger = best > coverage || (best === coverage && hit === semanticLeader);
    candidate.score = Math.max(candidate.score, stronger ? top * 1.05 : firstScore * Math.min(0.75, best / 4));
  }
}

// Prefer evidence in the requested speaker's own turn over a mention by
// someone else. Multi-speaker records don't establish who said which words.
function speaker(text: string) {
  if (text.length > 2048 || !text.includes(":")) return;
  const speakers = [...text.matchAll(/\b([A-Z][a-z]{2,}):\s/g)];
  if (speakers.length === 1) return speakers[0][1];
}

export function matchesSpeaker(query: string, text: string) {
  const name = speaker(text);
  return !!name && new RegExp(`\\b${name}\\b`).test(query);
}

// Expand a speaker's strongest result with one other turn sharing distinctive
// language. Exclude the timestamp, speaker tag and the query itself: those
// alone would link almost every turn in a conversation.
export function supportingTurn(db: BrainDb, query: string, hits: MemoryHit[], limit: number) {
  if (limit < 3 || hits.length < limit) return;
  const anchor = hits[0];
  const name = speaker(anchor.snippet);
  if (anchor.type !== "engram" || !name || !matchesSpeaker(query, anchor.snippet)) return;
  // Do not replace a near-tied result or the endpoints of a duration query.
  if (hits[limit - 1].score >= anchor.score * 0.5 || /\bhow long\b/i.test(query)) return;
  const turns = matchEngrams(db, `"${name}"`, 40).filter(hit => speaker(hit.snippet) === name);
  if (turns.length < 3) return;
  const excluded = new Set(contentTerms(query));
  const tokens = (text: string) => contentTerms(text.split(`${name}:`)[1] ?? "")
    .filter(term => term.length >= 4 && !excluded.has(term));
  const seeds = new Set(tokens(anchor.snippet));
  if (seeds.size < 2) return;
  const counts = new Map<string, number>();
  const candidates = turns.map(hit => {
    const terms = tokens(hit.snippet);
    const shared = terms.filter(term => seeds.has(term));
    for (const term of shared) counts.set(term, (counts.get(term) ?? 0) + 1);
    return { hit, shared, length: terms.length };
  });
  let best: MemoryHit | undefined;
  let high = 0, runnerUp = 0;
  for (const { hit, shared, length } of candidates) {
    if (hit.id === anchor.id || shared.length < 2) continue;
    const score = shared.reduce((sum, term) => sum + Math.log(turns.length / counts.get(term)!), 0) /
      Math.sqrt(length);
    if (score > high) {
      runnerUp = high;
      high = score;
      best = hit;
    } else runnerUp = Math.max(runnerUp, score);
  }
  if (!best || high < 0.5 || high === runnerUp) return;
  const { id } = best;
  if (hits.slice(0, limit).some(hit => hit.id === id)) return;
  return { ...best, score: hits[limit - 2].score };
}

// Follow an exact shared code only when it joins two distinct pieces of
// query evidence. Common codes and ambiguous paths do not get a rank boost.
export function identifierPair(db: BrainDb, local: MemoryHit[], terms: string[], query = "") {
  if (terms.length < 4) return;
  const matches = new Map<string, MemoryHit[]>();
  let probes = 0;
  for (const anchor of local) {
    const codes = anchor.snippet.match(/\b[A-Z]{1,8}[-_]?\d{2,12}\b/g);
    if (!codes) continue;
    const left = overlap(anchor.snippet, terms);
    if (left.length < 2) continue;
    for (const code of new Set(codes)) {
      if (++probes > 4) return;
      const hits = matchEngrams(db, `"${code}"`, 3);
      if (hits.length !== 2) continue;
      const other = hits.find(hit => hit.id !== anchor.id);
      if (!other || !other.snippet.includes(code)) continue;
      const right = overlap(other.snippet, terms);
      // Use the original name: term stemming can strip the last letter.
      if (right.length < 2 && !matchesSpeaker(query, other.snippet)) continue;
      if (!right.some(term => !left.includes(term)) ||
          !left.some(term => !right.includes(term))) continue;
      matches.set([anchor.id, other.id].sort().join(":"), [anchor, other]);
    }
  }
  if (matches.size === 1) return matches.values().next().value;
}

// Compare an explicit effective year with a single requested year. Never
// infer validity from ingestion time, or hide a sibling rule on date alone.
export function datedRevision(query: string, hits: MemoryHit[]) {
  const years = query.match(/\b(?:19|20)\d{2}\b/g);
  if (years?.length !== 1 || /\b(?:compare|history|changes|difference)\b/i.test(query)) return;
  const terms = contentTerms(query).filter(term => term.length >= 3 && term !== years[0]);
  const pairs: { preferred: MemoryHit; retired?: MemoryHit }[] = [];
  for (const update of hits) {
    if (update.type !== "engram") continue;
    const ref = update.snippet.match(/\beffective\s+((?:19|20)\d{2})\s*[,;:]?\s*(?:replaces|supersedes)\s+([^.!?\n]{1,160})/i);
    if (!ref) continue;
    const dates = ref[2].match(/\b(?:19|20)\d{2}\b/g);
    if (dates?.length !== 1 || dates[0] >= ref[1] || years[0] < dates[0]) continue;
    const scope = contentTerms(ref[2]).filter(term => term !== dates[0]);
    const subject = overlap(update.snippet.slice(0, ref.index), terms)
      .filter(term => !["revision", "updat", "amendment", "chang", "policy"].includes(term));
    if (!subject.length || scope.length < 2) continue;
    const prior = hits.filter(hit => {
      if (hit.type !== "engram" || hit === update || !hit.snippet.includes(dates[0])) return false;
      if (overlap(hit.snippet, subject).length !== subject.length ||
          overlap(hit.snippet, scope).length < 2) return false;
      // Require a shared query attribute beyond the subject and date.
      const shared = overlap(hit.snippet, terms.filter(term => !subject.includes(term) && !scope.includes(term)));
      return overlap(update.snippet, shared).length > 0;
    });
    if (prior.length !== 1) continue;
    if (years[0] < ref[1]) pairs.push({ preferred: prior[0] });
    else if (!/\b(?:before|prior|previous|original|earlier)\b/i.test(query)) {
      pairs.push({ preferred: update, retired: prior[0] });
    }
  }
  if (pairs.length === 1) return pairs[0];
}
