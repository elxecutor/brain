import type { BrainDb } from "./db.js";
import { listCoreEntries, normalizeClaim, type EngramRow } from "./memory.js";
import { listDecisions, type DecisionRow } from "./decisions.js";
import {
  findThread,
  listThreads,
  threadContext,
  type ThreadContext,
  type ThreadRow,
} from "./threads.js";

export interface BriefingOptions {
  threadRef?: string;
  limit?: number;
}

export interface Briefing {
  generatedAt: number;
  focus: { id: string; slug: string; title: string } | null;
  freshness: {
    lastTraceAt: number | null;
    lastSyncAt: number | null;
    pendingExtraction: number;
    openQuestions: number;
  };
  threads: Array<{
    id: string;
    slug: string;
    title: string;
    status: string;
    goal: string | null;
    nextAction: string | null;
    statusReason: string | null;
    lastTouchedAt: number;
    dependencyOf: string | null;
  }>;
  decisions: Array<{
    id: string;
    statement: string;
    rationale: string | null;
    alternatives: string[] | null;
    threadSlug: string | null;
    decidedAt: number;
  }>;
  engrams: Array<{
    id: string;
    claim: string;
    kind: string;
    threadSlug: string | null;
    evidence: number;
    dependencyOf: string | null;
  }>;
  core: Array<{ section: string; label: string | null; content: string; pinned: boolean }>;
  questions: Array<{ id: string; question: string; type: string; priority: number }>;
  recent: Array<{ id: string; startedAt: number; snippet: string }>;
}

function threadSlug(db: BrainDb, id: string | null): string | null {
  if (!id) return null;
  const row = db.prepare("SELECT slug FROM thread WHERE id = ?").get(id) as { slug: string } | undefined;
  return row?.slug ?? null;
}

function flatten(context: ThreadContext, via: string | null, out: ThreadContext[] = []): ThreadContext[] {
  out.push(Object.assign({}, context, { via } as unknown as Partial<ThreadContext>));
  for (const dependency of context.dependencies) flatten(dependency, context.thread.slug, out);
  return out;
}

function evidenceCounts(db: BrainDb, ids: string[]): Map<string, number> {
  if (ids.length === 0) return new Map();
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT engram_id, COUNT(*) AS n FROM engram_evidence WHERE engram_id IN (${placeholders}) GROUP BY engram_id`,
    )
    .all(...ids) as Array<{ engram_id: string; n: number }>;
  return new Map(rows.map((row) => [row.engram_id, row.n]));
}

export function buildBriefing(db: BrainDb, options: BriefingOptions = {}): Briefing {
  const limit = options.limit ?? 5;
  const lastTrace = db
    .prepare("SELECT MAX(started_at) AS at FROM trace WHERE kind = 'conversation'")
    .get() as { at: number | null };
  const lastSync = (() => {
    try {
      return db.prepare("SELECT MAX(updated_at) AS at FROM sync_state").get() as { at: number | null };
    } catch {
      return { at: null };
    }
  })();
  const pending = db
    .prepare("SELECT COUNT(*) AS n FROM trace WHERE extraction = 'pending'")
    .get() as { n: number };
  const openQuestions = db
    .prepare("SELECT COUNT(*) AS n FROM question WHERE status = 'open'")
    .get() as { n: number };

  const focusThread: ThreadRow | null = options.threadRef ? findThread(db, options.threadRef) : null;
  if (options.threadRef && !focusThread) throw new Error(`unknown thread: ${options.threadRef}`);

  let contexts: ThreadContext[];
  if (focusThread) {
    contexts = flatten(threadContext(db, focusThread.id), null);
  } else {
    contexts = listThreads(db, { status: "all", limit: 50 })
      .filter((thread) => ["active", "blocked", "dormant"].includes(thread.status))
      .map((thread) => ({
        thread,
        links: [],
        decisions: [],
        engrams: [],
        dependencies: [],
      }));
  }

  const dependencyOf = new Map<string, string | null>();
  for (const context of contexts) {
    dependencyOf.set(context.thread.id, (context as unknown as { via?: string | null }).via ?? null);
  }

  const threads = contexts.map((context) => ({
    id: context.thread.id,
    slug: context.thread.slug,
    title: context.thread.title,
    status: context.thread.status,
    goal: context.thread.goal,
    nextAction: context.thread.next_action,
    statusReason: context.thread.status_reason,
    lastTouchedAt: context.thread.last_touched_at,
    dependencyOf: dependencyOf.get(context.thread.id) ?? null,
  }));

  const threadIds = contexts.map((context) => context.thread.id);
  const decisions: DecisionRow[] = focusThread
    ? (threadIds.length > 0
        ? db
            .prepare(
              `SELECT * FROM decision WHERE status = 'active' AND thread_id IN (${threadIds
                .map(() => "?")
                .join(",")}) ORDER BY decided_at DESC`,
            )
            .all(...threadIds)
        : []
      ) as DecisionRow[]
    : listDecisions(db, { status: "active", limit: 50 });

  const engramRows: EngramRow[] = focusThread
    ? (threadIds.length > 0
        ? db
            .prepare(
              `SELECT * FROM engram WHERE status = 'active' AND thread_id IN (${threadIds
                .map(() => "?")
                .join(",")}) ORDER BY created_at DESC`,
            )
            .all(...threadIds)
        : []
      ) as EngramRow[]
    : db
        .prepare("SELECT * FROM engram WHERE status = 'active' ORDER BY created_at DESC LIMIT ?")
        .all(limit * 4) as EngramRow[];

  const counts = evidenceCounts(db, engramRows.map((row) => row.id));
  const decisionEngrams = new Set(decisions.map((decision) => decision.engram_id));
  const coreClaims = new Set(
    (db.prepare("SELECT content FROM core_entry WHERE status = 'active'").all() as Array<{ content: string }>).map(
      (row) => normalizeClaim(row.content),
    ),
  );
  const coreEvidence = new Set(
    (db.prepare("SELECT target FROM core_link WHERE kind = 'evidence'").all() as Array<{ target: string }>).map(
      (row) => row.target,
    ),
  );
  const visibleEngrams = engramRows
    .filter(
      (row) => !decisionEngrams.has(row.id) && !coreClaims.has(normalizeClaim(row.claim)) && !coreEvidence.has(row.id),
    )
    .slice(0, limit);
  const threadToDependency = new Map<string, string | null>();
  for (const [id, via] of dependencyOf.entries()) threadToDependency.set(id, via);

  const questions = db
    .prepare("SELECT id, question, type, priority FROM question WHERE status = 'open' ORDER BY priority, asked_at LIMIT ?")
    .all(limit * 2) as Array<{ id: string; question: string; type: string; priority: number }>;

  const recent = db
    .prepare(
      "SELECT id, started_at, user_text FROM trace WHERE kind = 'conversation' ORDER BY started_at DESC LIMIT ?",
    )
    .all(limit) as Array<{ id: string; started_at: number; user_text: string }>;

  return {
    generatedAt: Date.now(),
    focus: focusThread ? { id: focusThread.id, slug: focusThread.slug, title: focusThread.title } : null,
    freshness: {
      lastTraceAt: lastTrace.at,
      lastSyncAt: lastSync.at,
      pendingExtraction: pending.n,
      openQuestions: openQuestions.n,
    },
    threads,
    decisions: decisions.map((decision) => ({
      id: decision.id,
      statement: decision.statement,
      rationale: decision.rationale,
      alternatives: decision.alternatives ? (JSON.parse(decision.alternatives) as string[]) : null,
      threadSlug: threadSlug(db, decision.thread_id),
      decidedAt: decision.decided_at,
    })),
    engrams: visibleEngrams.map((engram) => ({
      id: engram.id,
      claim: engram.claim,
      kind: engram.kind,
      threadSlug: threadSlug(db, engram.thread_id),
      evidence: counts.get(engram.id) ?? 0,
      dependencyOf: engram.thread_id ? threadToDependency.get(engram.thread_id) ?? null : null,
    })),
    core: listCoreEntries(db, { status: "active" }).map((entry) => ({
      section: String(entry.section),
      label: entry.label === null ? null : String(entry.label),
      content: String(entry.content),
      pinned: Number(entry.pinned) === 1,
    })),
    questions,
    recent: recent.map((row) => ({
      id: row.id,
      startedAt: row.started_at,
      snippet: row.user_text.replace(/\s+/g, " ").slice(0, 160),
    })),
  };
}
