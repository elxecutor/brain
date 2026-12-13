import type { BrainDb } from "./db.js";
import { getEntity, mergeEntity, type EntityRow } from "./entities.js";
import { shortId } from "./ids.js";
import type { Vault } from "./vault.js";

export interface CandidateRow {
  id: string;
  left_id: string;
  right_id: string;
  score: number;
  reasons: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
  snooze_until: number | null;
}

export interface CandidateView extends Omit<CandidateRow, "reasons"> {
  reasons: string[];
  left: EntityRow;
  right: EntityRow;
}

export interface CandidateReport {
  entities: number;
  pairs: number;
  created: number;
}

function tokens(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

function compact(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function entityPairScore(
  left: EntityRow,
  right: EntityRow,
): { score: number; reasons: string[] } | null {
  if (left.id === right.id) return null;
  if (left.type !== right.type) return null;
  if (left.status !== "active" || right.status !== "active") return null;
  const leftTokens = tokens(left.canonical_name);
  const rightTokens = tokens(right.canonical_name);
  if (leftTokens.length === 0 || rightTokens.length === 0) return null;

  const reasons: string[] = [];
  const leftCompact = compact(left.canonical_name);
  const rightCompact = compact(right.canonical_name);
  if (leftCompact === rightCompact) {
    return { score: 1, reasons: ["identical normalized name"] };
  }

  const leftSet = new Set(leftTokens);
  const rightSet = new Set(rightTokens);
  const shared = [...leftSet].filter((token) => rightSet.has(token));
  const union = new Set([...leftTokens, ...rightTokens]);
  const jaccard = shared.length / union.size;
  if (shared.length > 0) reasons.push(`shared tokens: ${shared.join(", ")}`);

  const sameSurname =
    leftTokens.length > 1 && rightTokens.length > 1 && leftTokens[leftTokens.length - 1] === rightTokens[rightTokens.length - 1];
  if (sameSurname) reasons.push(`surname: ${leftTokens[leftTokens.length - 1]}`);
  const initialMatch = leftTokens[0][0] === rightTokens[0][0];
  const oneInitial = leftTokens[0].length === 1 || rightTokens[0].length === 1;
  if (initialMatch) reasons.push(`initial: ${leftTokens[0][0].toUpperCase()}`);

  let score = 0.5 * (sameSurname ? 1 : 0) + 0.3 * jaccard + 0.2 * (initialMatch ? 1 : 0);
  const shorter = leftCompact.length <= rightCompact.length ? leftCompact : rightCompact;
  const longer = leftCompact.length <= rightCompact.length ? rightCompact : leftCompact;
  if (shorter.length >= 4 && longer.includes(shorter)) {
    score = Math.max(score, 0.7);
    reasons.push("one name contains the other");
  }
  if (sameSurname && oneInitial && initialMatch) {
    reasons.push("initial matches surname");
  }
  return { score: Math.min(1, Number(score.toFixed(3))), reasons };
}

function activeEntities(db: BrainDb, type?: string): EntityRow[] {
  return (
    type
      ? db.prepare("SELECT * FROM entity WHERE status = 'active' AND type = ? ORDER BY canonical_name").all(type)
      : db.prepare("SELECT * FROM entity WHERE status = 'active' ORDER BY canonical_name").all()
  ) as EntityRow[];
}

export function generateEntityCandidates(
  db: BrainDb,
  options: { minScore?: number; type?: string; limit?: number } = {},
): CandidateReport {
  const minScore = options.minScore ?? 0.6;
  const entities = activeEntities(db, options.type);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO entity_candidate (id, left_id, right_id, score, reasons, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
  );
  let pairs = 0;
  let created = 0;
  const cap = options.limit ?? 200;
  for (let i = 0; i < entities.length; i += 1) {
    for (let j = i + 1; j < entities.length; j += 1) {
      const scored = entityPairScore(entities[i], entities[j]);
      if (!scored || scored.score < minScore) continue;
      pairs += 1;
      if (created >= cap) continue;
      const [left, right] = [entities[i].id, entities[j].id].sort();
      const result = insert.run(
        shortId("cand", left, right),
        left,
        right,
        scored.score,
        JSON.stringify(scored.reasons),
        Date.now(),
      );
      created += result.changes;
    }
  }
  return { entities: entities.length, pairs, created };
}

function hydrate(db: BrainDb, row: CandidateRow): CandidateView | null {
  const left = getEntity(db, row.left_id);
  const right = getEntity(db, row.right_id);
  if (!left || !right) return null;
  return {
    ...row,
    reasons: (() => {
      try {
        const parsed = JSON.parse(row.reasons);
        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    })(),
    left,
    right,
  };
}

export function listEntityCandidates(
  db: BrainDb,
  options: { status?: string; limit?: number } = {},
): CandidateView[] {
  const status = options.status ?? "pending";
  const limit = options.limit ?? 20;
  const rows =
    status === "all"
      ? (db
          .prepare(`SELECT * FROM entity_candidate ORDER BY score DESC, created_at DESC LIMIT ?`)
          .all(limit) as CandidateRow[])
      : (db
          .prepare(
            `SELECT * FROM entity_candidate WHERE status = ? ORDER BY score DESC, created_at DESC LIMIT ?`,
          )
          .all(status, limit) as CandidateRow[]);
  return rows.map((row) => hydrate(db, row)).filter((row): row is CandidateView => row !== null);
}

export function findCandidate(db: BrainDb, ref: string): CandidateRow | null {
  const exact = db.prepare("SELECT * FROM entity_candidate WHERE id = ?").get(ref) as CandidateRow | undefined;
  if (exact) return exact;
  const matches = db
    .prepare("SELECT * FROM entity_candidate WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2")
    .all(`${ref}%`) as CandidateRow[];
  return matches.length === 1 ? matches[0] : null;
}

export function acceptEntityCandidate(
  db: BrainDb,
  ref: string,
  options: { winner?: string } = {},
  vault?: Vault | null,
): { candidate: CandidateView; winner: EntityRow; loser: EntityRow } {
  const candidate = findCandidate(db, ref);
  if (!candidate) throw new Error(`unknown candidate: ${ref}`);
  if (candidate.status !== "pending") throw new Error(`candidate ${candidate.id} is ${candidate.status}`);
  const view = hydrate(db, candidate);
  if (!view) throw new Error(`candidate ${candidate.id} points at a missing entity`);
  let winner: EntityRow;
  if (options.winner) {
    const chosen = [view.left, view.right].find(
      (entity) => entity.id === options.winner || entity.id.startsWith(options.winner!),
    );
    if (!chosen) throw new Error(`--winner must be ${view.left.id} or ${view.right.id}`);
    winner = chosen;
  } else {
    winner =
      view.right.mention_count > view.left.mention_count
        ? view.right
        : view.left.mention_count > view.right.mention_count
          ? view.left
          : view.right.canonical_name.length >= view.left.canonical_name.length
            ? view.right
            : view.left;
  }
  const loser = winner.id === view.left.id ? view.right : view.left;
  mergeEntity(db, loser.id, winner.id, vault ?? null);
  db.prepare("UPDATE entity_candidate SET status = 'accepted', resolved_at = ? WHERE id = ?").run(
    Date.now(),
    candidate.id,
  );
  const updated = hydrate(db, { ...candidate, status: "accepted", resolved_at: Date.now() });
  return { candidate: updated ?? view, winner, loser };
}

export function rejectEntityCandidate(
  db: BrainDb,
  ref: string,
  reason: string | null = null,
): CandidateView {
  const candidate = findCandidate(db, ref);
  if (!candidate) throw new Error(`unknown candidate: ${ref}`);
  if (candidate.status !== "pending") throw new Error(`candidate ${candidate.id} is ${candidate.status}`);
  const reasons = (() => {
    try {
      const parsed = JSON.parse(candidate.reasons);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  })();
  if (reason) reasons.push(`rejected: ${reason}`);
  db.prepare("UPDATE entity_candidate SET status = 'rejected', reasons = ?, resolved_at = ? WHERE id = ?").run(
    JSON.stringify(reasons),
    Date.now(),
    candidate.id,
  );
  const view = hydrate(db, { ...candidate, status: "rejected", reasons: JSON.stringify(reasons) });
  if (!view) throw new Error(`candidate ${candidate.id} points at a missing entity`);
  return view;
}
