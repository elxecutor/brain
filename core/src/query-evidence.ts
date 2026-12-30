import type { BrainDb } from "./db.js";
import { matchEngrams, type MemoryHit } from "./search.js";
import { contentTerms } from "./trace.js";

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

// Recover dense matching passages from vector results even when BM25
// penalized the parent for length. Keep the normal ranking for broad matches.
export function promotePassages(query: string, vectors: MemoryHit[], ranked: MemoryHit[], firstScore: number) {
  const candidates = vectors.slice(0, 12).filter(hit => hit.type === "engram" && hit.snippet.length >= 512);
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
export function matchesSpeaker(query: string, text: string) {
  if (text.length > 2048 || !text.includes(":")) return false;
  const speakers = [...text.matchAll(/\b([A-Z][a-z]{2,}):\s/g)];
  if (speakers.length !== 1) return false;
  return new RegExp(`\\b${speakers[0][1]}\\b`).test(query);
}

// Follow an exact shared code only when it joins two distinct pieces of
// query evidence. Common codes and ambiguous paths do not get a rank boost.
export function identifierPair(db: BrainDb, local: MemoryHit[], terms: string[]) {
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
      if (right.length < 2 || !right.some(term => !left.includes(term)) ||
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
