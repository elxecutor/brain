import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import type { EngramRow } from "./memory.js";
import { writeMarkdown, type Vault } from "./vault.js";

export interface ThreadRow {
  id: string;
  slug: string;
  title: string;
  goal: string | null;
  intent: string | null;
  status: string;
  status_reason: string | null;
  next_action: string | null;
  outcome: string | null;
  parent_id: string | null;
  supersedes_id: string | null;
  salience: number | null;
  origin: string;
  confirmed: number;
  opened_at: number;
  last_touched_at: number;
  stale_at: number | null;
  closed_at: number | null;
}

export function threadVaultPath(row: Pick<ThreadRow, "slug">): string {
  return `threads/${row.slug}.md`;
}

export function writeThreadVault(vault: Vault, row: ThreadRow, links: string[]): void {
  writeMarkdown(
    vault,
    threadVaultPath(row),
    [
      ["id", row.id],
      ["slug", row.slug],
      ["title", row.title],
      ["goal", row.goal],
      ["intent", row.intent],
      ["status", row.status],
      ["status_reason", row.status_reason],
      ["next_action", row.next_action],
      ["outcome", row.outcome],
      ["parent_id", row.parent_id],
      ["supersedes_id", row.supersedes_id],
      ["salience", row.salience],
      ["origin", row.origin],
      ["confirmed", row.confirmed === 1],
      ["opened_at", row.opened_at],
      ["last_touched_at", row.last_touched_at],
      ["stale_at", row.stale_at],
      ["closed_at", row.closed_at],
      ["links", links],
    ],
    `# ${row.title}`,
  );
}

function threadLinks(db: BrainDb, threadId: string): string[] {
  return (
    db
      .prepare(
        "SELECT relation, target_kind, target_id FROM thread_link WHERE thread_id = ? ORDER BY relation, target_kind, target_id",
      )
      .all(threadId) as Array<{ relation: string; target_kind: string; target_id: string }>
  ).map((link) => `${link.relation}:${link.target_kind}:${link.target_id}`);
}

export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80);
  return slug || `thread-${Date.now()}`;
}

export function findThread(db: BrainDb, ref: string): ThreadRow | null {
  const row = db
    .prepare("SELECT * FROM thread WHERE id = ? OR slug = ? ORDER BY id = ? DESC LIMIT 1")
    .get(ref, ref, ref) as ThreadRow | undefined;
  return row ?? null;
}

export function requireThread(db: BrainDb, ref: string): ThreadRow {
  const thread = findThread(db, ref);
  if (!thread) throw new Error(`unknown thread: ${ref}`);
  return thread;
}

export interface ThreadInput {
  title: string;
  slug?: string;
  goal?: string | null;
  intent?: string | null;
  status?: string;
  statusReason?: string | null;
  nextAction?: string | null;
  parentId?: string | null;
  salience?: number | null;
  origin?: string;
  confirmed?: boolean;
}

export function createThread(
  db: BrainDb,
  input: ThreadInput,
  vault?: Vault | null,
): { thread: ThreadRow; created: boolean } {
  const title = input.title.trim();
  if (!title) throw new Error("title is required");
  const slug = input.slug ? slugify(input.slug) : slugify(title);
  const existing = db.prepare("SELECT * FROM thread WHERE slug = ?").get(slug) as ThreadRow | undefined;
  if (existing) {
    if (existing.title !== title) throw new Error(`thread slug already exists: ${slug}`);
    return { thread: existing, created: false };
  }
  const now = Date.now();
  const status = input.status ?? "active";
  const row: ThreadRow = {
    id: shortId("thr", slug),
    slug,
    title,
    goal: input.goal ?? null,
    intent: input.intent ?? null,
    status,
    status_reason: input.statusReason ?? null,
    next_action: input.nextAction ?? null,
    outcome: null,
    parent_id: input.parentId ?? null,
    supersedes_id: null,
    salience: input.salience ?? null,
    origin: input.origin ?? "user",
    confirmed: input.confirmed === false ? 0 : 1,
    opened_at: now,
    last_touched_at: now,
    stale_at: null,
    closed_at: status === "completed" || status === "abandoned" ? now : null,
  };
  if (vault) writeThreadVault(vault, row, []);
  db.prepare(
    `INSERT INTO thread (
       id, slug, title, goal, intent, status, status_reason, next_action, outcome,
       parent_id, salience, origin, confirmed, opened_at, last_touched_at, closed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.slug,
    row.title,
    row.goal,
    row.intent,
    row.status,
    row.status_reason,
    row.next_action,
    row.parent_id,
    row.salience,
    row.origin,
    row.confirmed,
    row.opened_at,
    row.last_touched_at,
    row.closed_at,
  );
  return { thread: requireThread(db, slug), created: true };
}

export function listThreads(db: BrainDb, options: { status?: string; limit?: number } = {}): ThreadRow[] {
  if (options.status && options.status !== "all") {
    return db
      .prepare("SELECT * FROM thread WHERE status = ? ORDER BY last_touched_at DESC LIMIT ?")
      .all(options.status, options.limit ?? 50) as ThreadRow[];
  }
  return db
    .prepare("SELECT * FROM thread ORDER BY last_touched_at DESC LIMIT ?")
    .all(options.limit ?? 50) as ThreadRow[];
}

export interface ThreadPatch {
  status?: string;
  statusReason?: string | null;
  nextAction?: string | null;
  outcome?: string | null;
  goal?: string | null;
  intent?: string | null;
  salience?: number | null;
  title?: string;
}

export function updateThread(
  db: BrainDb,
  ref: string,
  patch: ThreadPatch,
  vault?: Vault | null,
): ThreadRow {
  const thread = requireThread(db, ref);
  const now = Date.now();
  const status = patch.status ?? thread.status;
  const closed = status === "completed" || status === "abandoned";
  const next: ThreadRow = {
    ...thread,
    title: patch.title ?? thread.title,
    goal: patch.goal !== undefined ? patch.goal : thread.goal,
    intent: patch.intent !== undefined ? patch.intent : thread.intent,
    status,
    status_reason: patch.statusReason !== undefined ? patch.statusReason : thread.status_reason,
    next_action: patch.nextAction !== undefined ? patch.nextAction : thread.next_action,
    outcome: patch.outcome !== undefined ? patch.outcome : thread.outcome,
    salience: patch.salience !== undefined ? patch.salience : thread.salience,
    last_touched_at: now,
    closed_at: closed ? (thread.closed_at ?? now) : null,
  };
  if (vault) writeThreadVault(vault, next, threadLinks(db, thread.id));
  db.prepare(
    `UPDATE thread SET
       title = ?, goal = ?, intent = ?, status = ?, status_reason = ?, next_action = ?,
       outcome = ?, salience = ?, last_touched_at = ?, closed_at = ?
     WHERE id = ?`,
  ).run(
    next.title,
    next.goal,
    next.intent,
    next.status,
    next.status_reason,
    next.next_action,
    next.outcome,
    next.salience,
    next.last_touched_at,
    next.closed_at,
    thread.id,
  );
  return requireThread(db, thread.id);
}

export function targetKind(id: string): string {
  if (id.startsWith("eng_")) return "engram";
  if (id.startsWith("core_")) return "core";
  if (id.startsWith("art_")) return "artifact";
  if (id.startsWith("ent_")) return "entity";
  if (id.startsWith("thr_")) return "thread";
  if (id.startsWith("dec_")) return "decision";
  if (id.startsWith("trc_")) return "trace";
  throw new Error(`cannot infer target kind from id: ${id}`);
}

const RELATIONS = new Set(["produced", "depends_on", "about", "supersedes"]);

export function linkThread(
  db: BrainDb,
  ref: string,
  relation: string,
  targetId: string,
  vault?: Vault | null,
): void {
  if (!RELATIONS.has(relation)) throw new Error(`invalid thread relation: ${relation}`);
  const thread = requireThread(db, ref);
  const kind = targetKind(targetId);
  const table =
    kind === "thread" ? "thread" : kind === "engram" ? "engram" : kind === "artifact" ? "artifact" : null;
  if (table) {
    const row = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(targetId);
    if (!row) throw new Error(`unknown ${kind}: ${targetId}`);
  }
  const links = [...new Set([...threadLinks(db, thread.id), `${relation}:${kind}:${targetId}`])];
  const now = Date.now();
  if (vault) writeThreadVault(vault, { ...thread, last_touched_at: now }, links);
  db.prepare(
    `INSERT OR IGNORE INTO thread_link (thread_id, relation, target_kind, target_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(thread.id, relation, kind, targetId, now);
  db.prepare("UPDATE thread SET last_touched_at = ? WHERE id = ?").run(now, thread.id);
}

export interface ThreadContext {
  thread: ThreadRow;
  links: Array<{ relation: string; target_kind: string; target_id: string }>;
  decisions: Array<Record<string, unknown>>;
  engrams: EngramRow[];
  dependencies: ThreadContext[];
}

export function threadContext(db: BrainDb, ref: string, depth = 2, seen = new Set<string>()): ThreadContext {
  const thread = requireThread(db, ref);
  if (seen.has(thread.id) || depth < 0) {
    return { thread, links: [], decisions: [], engrams: [], dependencies: [] };
  }
  seen.add(thread.id);
  const links = db
    .prepare("SELECT relation, target_kind, target_id FROM thread_link WHERE thread_id = ? ORDER BY relation, target_id")
    .all(thread.id) as Array<{ relation: string; target_kind: string; target_id: string }>;
  const decisions = db
    .prepare("SELECT * FROM decision WHERE thread_id = ? AND status = 'active' ORDER BY decided_at DESC")
    .all(thread.id) as Array<Record<string, unknown>>;
  const decisionEngrams = new Set(decisions.map((decision) => String(decision.engram_id)));
  const engrams = (
    db
      .prepare("SELECT * FROM engram WHERE thread_id = ? AND status = 'active' ORDER BY created_at DESC")
      .all(thread.id) as EngramRow[]
  ).filter((engram) => !decisionEngrams.has(engram.id));
  const dependencies: ThreadContext[] = [];
  for (const link of links) {
    if (link.relation !== "depends_on" || link.target_kind !== "thread") continue;
    if (seen.has(link.target_id)) continue;
    dependencies.push(threadContext(db, link.target_id, depth - 1, seen));
  }
  return { thread, links, decisions, engrams, dependencies };
}
