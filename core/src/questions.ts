import type { BrainDb } from "./db.js";
import { addEngram, findEngram, normalizeClaim, setEngramStatus, type EngramRow } from "./memory.js";
import type { Vault } from "./vault.js";

export interface QuestionRow {
  id: string;
  type: string;
  priority: number;
  question: string;
  header: string | null;
  options: string | null;
  target_kind: string | null;
  target_left: string | null;
  target_right: string | null;
  evidence: string | null;
  status: string;
  answer: string | null;
  asked_at: number | null;
  answered_at: number | null;
  dedupe_key: string | null;
}

export interface QuestionResolution {
  winner: string | null;
  created: string | null;
  superseded: string[];
  activated: string | null;
}

export interface AnswerResult {
  question: QuestionRow;
  resolution: QuestionResolution | null;
}

export function listQuestions(
  db: BrainDb,
  options: { status?: string; limit?: number } = {},
): QuestionRow[] {
  const status = options.status ?? "open";
  const limit = options.limit ?? 20;
  if (status === "all") {
    return db
      .prepare("SELECT * FROM question ORDER BY priority, asked_at DESC LIMIT ?")
      .all(limit) as QuestionRow[];
  }
  return db
    .prepare("SELECT * FROM question WHERE status = ? ORDER BY priority, asked_at DESC LIMIT ?")
    .all(status, limit) as QuestionRow[];
}

export function findQuestion(db: BrainDb, ref: string): QuestionRow | null {
  const exact = db.prepare("SELECT * FROM question WHERE id = ?").get(ref) as QuestionRow | undefined;
  if (exact) return exact;
  const matches = db
    .prepare("SELECT * FROM question WHERE id LIKE ? ORDER BY asked_at DESC LIMIT 2")
    .all(`${ref}%`) as QuestionRow[];
  return matches.length === 1 ? matches[0] : null;
}

function openQuestion(db: BrainDb, ref: string): QuestionRow {
  const row = findQuestion(db, ref);
  if (!row) throw new Error(`unknown question: ${ref}`);
  if (row.status !== "open" && row.status !== "snoozed") {
    throw new Error(`question ${row.id} is already ${row.status}`);
  }
  return row;
}

export function answerQuestion(db: BrainDb, ref: string, answer: string): QuestionRow {
  const text = answer.trim();
  if (!text) throw new Error("answer is required");
  const row = openQuestion(db, ref);
  const answeredAt = Date.now();
  db.prepare("UPDATE question SET status = 'answered', answer = ?, answered_at = ? WHERE id = ?").run(
    text,
    answeredAt,
    row.id,
  );
  return { ...row, status: "answered", answer: text, answered_at: answeredAt };
}

export function dismissQuestion(db: BrainDb, ref: string, reason: string | null = null): QuestionRow {
  const row = openQuestion(db, ref);
  const answeredAt = Date.now();
  db.prepare("UPDATE question SET status = 'dismissed', answer = ?, answered_at = ? WHERE id = ?").run(
    reason,
    answeredAt,
    row.id,
  );
  return { ...row, status: "dismissed", answer: reason, answered_at: answeredAt };
}

function evidenceIds(db: BrainDb, row: QuestionRow): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.evidence ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const existing: string[] = [];
  const check = db.prepare("SELECT 1 AS ok FROM trace WHERE id = ?");
  for (const value of parsed) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (check.get(value)) existing.push(value);
  }
  return existing;
}

function predicateFromKey(key: string | null): string | null {
  if (!key || !key.startsWith("contradiction:")) return null;
  const parts = key.split(":");
  return parts.length >= 3 && parts[1] ? parts[1] : null;
}

function matchTarget(row: EngramRow | null, answer: string): boolean {
  if (!row) return false;
  const needle = normalizeClaim(answer);
  if (!needle) return false;
  return normalizeClaim(row.claim) === needle || normalizeClaim(row.object_text ?? "") === needle;
}

function deriveClaim(template: EngramRow | null, objectText: string, answer: string): string {
  const claim = template?.claim ?? "";
  const object = template?.object_text ?? "";
  if (claim && object && claim.includes(object)) {
    return claim.replace(object, objectText);
  }
  if (claim && objectText) return `${claim} (${objectText})`;
  return answer;
}

export function resolveQuestion(
  db: BrainDb,
  vault: Vault | null,
  ref: string,
  answer: string,
  options: { claim?: string; kind?: string; predicate?: string; object?: string } = {},
): AnswerResult {
  const text = answer.trim();
  if (!text) throw new Error("answer is required");
  const row = openQuestion(db, ref);
  const vague = /^(both|neither|either|unknown|not sure|unsure)$/i.test(text);
  const targets: EngramRow[] = [];
  if (row.target_kind === "engram") {
    for (const id of [row.target_left, row.target_right]) {
      if (!id) continue;
      const engram = findEngram(db, id);
      if (engram) targets.push(engram);
    }
  }

  const matches = targets.filter((target) => matchTarget(target, text));
  if (vague && matches.length !== 1) {
    throw new Error("ambiguous answer; name one value or pass --claim");
  }

  let resolution: QuestionResolution | null = null;
  if (row.target_kind === "engram" && targets.length > 0) {
    resolution = { winner: null, created: null, superseded: [], activated: null };
    let winner = matches.length === 1 ? matches[0] : null;
    if (!winner) {
      const template =
        targets.find((target) => target.object_text && target.claim.includes(target.object_text)) ?? targets[0];
      const objectText = options.object ?? text;
      const claim = options.claim ?? deriveClaim(template, objectText, text);
      const created = addEngram(
        db,
        {
          claim,
          kind: options.kind ?? template.kind ?? "fact",
          predicate: options.predicate ?? predicateFromKey(row.dedupe_key),
          objectText,
          confidence: 1,
          origin: "stated",
          evidence: evidenceIds(db, row),
        },
        vault,
      );
      const createdRow = findEngram(db, created.id);
      if (createdRow) {
        winner = createdRow;
        resolution.created = createdRow.id;
      }
    }
    if (winner) {
      resolution.winner = winner.id;
      if (winner.status !== "active") {
        setEngramStatus(db, winner.id, "active", vault, null);
        resolution.activated = winner.id;
      }
      for (const loser of targets) {
        if (loser.id === winner.id) continue;
        if (loser.status !== "active" && loser.status !== "disputed") continue;
        setEngramStatus(db, loser.id, "superseded", vault, winner.id);
        resolution.superseded.push(loser.id);
      }
    }
  }

  const question = answerQuestion(db, row.id, text);
  return { question, resolution };
}
