import type { BrainDb } from "./db.js";
import { matchEngrams, type MemoryHit } from "./search.js";
import { contentTerms } from "./trace.js";

function overlap(text: string, terms: string[]) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return terms.filter(term => words.some(word => word.startsWith(term)));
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
