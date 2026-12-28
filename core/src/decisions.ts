import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import { addEngram, getEngram, writeEngramVault } from "./memory.js";
import { writeMarkdown, type Vault } from "./vault.js";

export interface DecisionInput {
  statement: string;
  threadId?: string | null;
  rationale?: string | null;
  alternatives?: string[];
  evidence?: string[];
  traceId?: string | null;
  decidedAt?: number | null;
  reversibleUntil?: number | null;
}

export interface DecisionRow {
  id: string;
  engram_id: string;
  thread_id: string | null;
  statement: string;
  rationale: string | null;
  alternatives: string | null;
  status: string;
  decided_at: number;
  reversible_until: number | null;
  trace_id: string | null;
  superseded_by: string | null;
}

export function writeDecisionVault(vault: Vault, row: DecisionRow): void {
  writeMarkdown(
    vault,
    `decisions/${row.id}.md`,
    [
      ["id", row.id],
      ["engram_id", row.engram_id],
      ["thread_id", row.thread_id],
      ["status", row.status],
      ["decided_at", row.decided_at],
      ["rationale", row.rationale],
      ["reversible_until", row.reversible_until],
      ["trace_id", row.trace_id],
      ["superseded_by", row.superseded_by],
      ["alternatives", row.alternatives ? (JSON.parse(row.alternatives) as string[]) : []],
    ],
    row.statement,
  );
}

export function findDecision(db: BrainDb, ref: string): DecisionRow | null {
  const row = db
    .prepare("SELECT * FROM decision WHERE id = ? OR engram_id = ? LIMIT 1")
    .get(ref, ref) as DecisionRow | undefined;
  return row ?? null;
}

export function createDecision(
  db: BrainDb,
  input: DecisionInput,
  vault?: Vault | null,
): { decision: DecisionRow; created: boolean } {
  const statement = input.statement.trim();
  if (!statement) throw new Error("statement is required");
  const engram = addEngram(
    db,
    {
      claim: statement,
      kind: "fact",
      threadId: input.threadId ?? null,
      evidence: input.evidence,
      origin: "stated",
      status: "active",
      relation: "source",
    },
    vault,
  );
  const id = shortId("dec", engram.id);
  const existing = db.prepare("SELECT * FROM decision WHERE id = ?").get(id) as DecisionRow | undefined;
  if (existing) return { decision: existing, created: false };
  const now = Date.now();
  const row: DecisionRow = {
    id,
    engram_id: engram.id,
    thread_id: input.threadId ?? null,
    statement,
    rationale: input.rationale ?? null,
    alternatives:
      input.alternatives && input.alternatives.length > 0 ? JSON.stringify(input.alternatives) : null,
    status: "active",
    decided_at: input.decidedAt ?? now,
    reversible_until: input.reversibleUntil ?? null,
    trace_id: input.traceId ?? engram.evidence[0] ?? null,
    superseded_by: null,
  };
  if (vault) writeDecisionVault(vault, row);
  db.prepare(
    `INSERT INTO decision (
       id, engram_id, thread_id, statement, rationale, alternatives, status,
       decided_at, reversible_until, trace_id, superseded_by
     ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`,
  ).run(
    row.id,
    row.engram_id,
    row.thread_id,
    row.statement,
    row.rationale,
    row.alternatives,
    row.decided_at,
    row.reversible_until,
    row.trace_id,
  );
  return { decision: findDecision(db, id)!, created: true };
}

export function listDecisions(
  db: BrainDb,
  options: { threadId?: string; status?: string; limit?: number } = {},
): DecisionRow[] {
  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (options.threadId) {
    conditions.push("thread_id = ?");
    params.push(options.threadId);
  }
  if (options.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(options.limit ?? 50);
  return db
    .prepare(`SELECT * FROM decision ${where} ORDER BY decided_at DESC LIMIT ?`)
    .all(...params) as DecisionRow[];
}

export function reverseDecision(
  db: BrainDb,
  ref: string,
  supersededBy?: string | null,
  vault?: Vault | null,
): DecisionRow {
  const decision = findDecision(db, ref);
  if (!decision) throw new Error(`unknown decision: ${ref}`);
  if (decision.status !== "active") return decision;
  let replacement: DecisionRow | null = null;
  if (supersededBy) {
    replacement = findDecision(db, supersededBy);
    if (!replacement) throw new Error(`unknown replacement decision: ${supersededBy}`);
  }
  const now = Date.now();
  const next: DecisionRow = {
    ...decision,
    status: replacement ? "superseded" : "reversed",
    superseded_by: replacement?.id ?? null,
  };
  const engram = getEngram(db, decision.engram_id);
  if (vault) {
    writeDecisionVault(vault, next);
    if (engram) {
      writeEngramVault(
        vault,
        {
          ...engram,
          status: replacement ? "superseded" : "retracted",
          superseded_by: replacement?.engram_id ?? null,
          updated_at: now,
        },
        engram.evidence,
      );
    }
  }
  db.prepare("UPDATE decision SET status = ?, superseded_by = ? WHERE id = ?").run(
    next.status,
    next.superseded_by,
    decision.id,
  );
  db.prepare("UPDATE engram SET status = ?, superseded_by = ?, updated_at = ? WHERE id = ?").run(
    replacement ? "superseded" : "retracted",
    replacement?.engram_id ?? null,
    now,
    decision.engram_id,
  );
  return findDecision(db, decision.id)!;
}
