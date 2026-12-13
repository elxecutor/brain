import type { BrainDb } from "./db.js";
import { listEntityCandidates } from "./candidates.js";
import { listQuestions, type QuestionRow } from "./questions.js";

export type ReviewKind = "candidates" | "questions" | "disputes";

export interface ReviewCandidate {
  id: string;
  score: number;
  left: { id: string; name: string };
  right: { id: string; name: string };
  reasons: string[];
  action: string;
}

export interface ReviewQuestion {
  id: string;
  type: string;
  priority: number;
  question: string;
  action: string;
}

export interface ReviewDispute {
  id: string;
  claim: string;
  action: string;
}

export interface ReviewReport {
  generatedAt: number;
  counts: { candidates: number; questions: number; disputes: number; total: number };
  candidates: ReviewCandidate[];
  questions: ReviewQuestion[];
  disputes: ReviewDispute[];
}

function count(db: BrainDb, sql: string): number {
  return Number((db.prepare(sql).get() as { n: number }).n);
}

export function reviewQueue(
  db: BrainDb,
  options: { kind?: ReviewKind | "all"; limit?: number } = {},
): ReviewReport {
  const kind = options.kind ?? "all";
  const limit = Math.max(1, options.limit ?? 10);

  const counts = {
    candidates: count(db, "SELECT COUNT(*) AS n FROM entity_candidate WHERE status = 'pending'"),
    questions: count(db, "SELECT COUNT(*) AS n FROM question WHERE status = 'open'"),
    disputes: count(db, "SELECT COUNT(*) AS n FROM engram WHERE status = 'disputed'"),
  };

  const candidates =
    kind === "all" || kind === "candidates"
      ? listEntityCandidates(db, { status: "pending", limit }).map((row) => ({
          id: row.id,
          score: row.score,
          left: { id: row.left.id, name: row.left.canonical_name },
          right: { id: row.right.id, name: row.right.canonical_name },
          reasons: row.reasons,
          action: `brain entity accept ${row.id} --winner ${row.left.id}`,
        }))
      : [];

  const questions =
    kind === "all" || kind === "questions"
      ? listQuestions(db, { status: "open", limit }).map((row: QuestionRow) => ({
          id: row.id,
          type: row.type,
          priority: row.priority,
          question: row.question,
          action: `brain question answer ${row.id} "<answer>"`,
        }))
      : [];

  const disputes =
    kind === "all" || kind === "disputes"
      ? (
          db
            .prepare(
              `SELECT id, claim FROM engram WHERE status = 'disputed'
                 ORDER BY updated_at DESC, id LIMIT ?`,
            )
            .all(limit) as Array<{ id: string; claim: string }>
        ).map((row) => ({
          id: row.id,
          claim: row.claim,
          action: `brain engram list --status disputed`,
        }))
      : [];

  return {
    generatedAt: Date.now(),
    counts: {
      ...counts,
      total: counts.candidates + counts.questions + counts.disputes,
    },
    candidates,
    questions,
    disputes,
  };
}
