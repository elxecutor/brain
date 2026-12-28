import type { BrainDb } from "./db.js";
import { listMarkdown, readMarkdown, type Vault, type VaultValue } from "./vault.js";

export interface ReindexReport {
  threads: number;
  engrams: number;
  evidence: number;
  decisions: number;
  core: number;
  coreLinks: number;
  threadLinks: number;
  entities: number;
  entityAliases: number;
  entitiesRemoved: number;
  files: number;
}

export interface ThreadRecord {
  path: string;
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
  links: Array<{ relation: string; target_kind: string; target_id: string }>;
  body: string;
}

export interface EngramRecord {
  path: string;
  id: string;
  kind: string;
  claim: string;
  subject_id: string | null;
  predicate: string | null;
  object_text: string | null;
  object_id: string | null;
  valid_from: number | null;
  valid_to: number | null;
  event_at: number | null;
  confidence: number;
  origin: string;
  polarity: string;
  status: string;
  superseded_by: string | null;
  thread_id: string | null;
  extraction_run_id: string | null;
  salience: number | null;
  stability: number | null;
  last_accessed_at: number | null;
  created_at: number;
  updated_at: number;
  relation: string;
  evidence: string[];
}

export interface EntityRecord {
  path: string;
  id: string;
  type: string;
  canonical_name: string;
  normalized: string;
  summary: string | null;
  status: string;
  merged_into: string | null;
  first_seen: number | null;
  aliases: string[];
}

export interface DecisionRecord {
  path: string;
  id: string;
  engram_id: string;
  thread_id: string | null;
  statement: string;
  rationale: string | null;
  alternatives: string[];
  status: string;
  decided_at: number;
  reversible_until: number | null;
  trace_id: string | null;
  superseded_by: string | null;
}

export interface CoreRecord {
  path: string;
  id: string;
  section: string;
  label: string | null;
  content: string;
  origin: string;
  polarity: string;
  confidence: number | null;
  status: string;
  superseded_by: string | null;
  pinned: number;
  first_seen: number | null;
  last_confirmed: number | null;
  thread_id: string | null;
  support_count: number | null;
  links: Array<{ kind: string; target: string }>;
}

export interface VaultRecords {
  files: number;
  entities: EntityRecord[];
  threads: ThreadRecord[];
  engrams: EngramRecord[];
  decisions: DecisionRecord[];
  core: CoreRecord[];
}

export interface DriftReport {
  files: number;
  vault: { entities: number; threads: number; engrams: number; decisions: number; core: number };
  index: { entities: number; threads: number; engrams: number; decisions: number; core: number };
  inSync: boolean;
  missingInIndex: string[];
  missingInVault: string[];
  mismatched: Array<{ kind: string; id: string; fields: string[] }>;
  missingEvidence: string[];
}

function str(fields: Record<string, VaultValue>, key: string, fallback = ""): string {
  const value = fields[key];
  if (value === undefined || value === null) return fallback;
  if (Array.isArray(value)) throw new Error(`field ${key} must be a scalar`);
  return String(value);
}

function optStr(fields: Record<string, VaultValue>, key: string): string | null {
  const value = fields[key];
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) throw new Error(`field ${key} must be a scalar`);
  const text = String(value);
  return text.length > 0 ? text : null;
}

function num(fields: Record<string, VaultValue>, key: string, fallback: number | null = null): number | null {
  const value = fields[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number") return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(fields: Record<string, VaultValue>, key: string, fallback = false): boolean {
  const value = fields[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  return String(value) === "true" || String(value) === "1";
}

function arr(fields: Record<string, VaultValue>, key: string): string[] {
  const value = fields[key];
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  return [String(value)];
}

function bodyOf(body: string): string {
  return body.replace(/\n$/, "");
}

function tableCount(db: BrainDb, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function normalizeName(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function readVaultRecords(vault: Vault): VaultRecords {
  const entityFiles = listMarkdown(vault, "entities");
  const threadFiles = listMarkdown(vault, "threads");
  const engramFiles = listMarkdown(vault, "engrams");
  const decisionFiles = listMarkdown(vault, "decisions");
  const coreFiles = listMarkdown(vault, "core");
  const files =
    entityFiles.length + threadFiles.length + engramFiles.length + decisionFiles.length + coreFiles.length;

  const entities = entityFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    const canonical = str(fields, "canonical_name");
    const summary = bodyOf(body).trim();
    return {
      path,
      id: str(fields, "id"),
      type: str(fields, "type"),
      canonical_name: canonical,
      normalized: str(fields, "normalized", normalizeName(canonical)),
      summary: summary.length > 0 ? summary : null,
      status: str(fields, "status", "active"),
      merged_into: optStr(fields, "merged_into"),
      first_seen: num(fields, "first_seen"),
      aliases: arr(fields, "aliases"),
    };
  });
  for (const entity of entities) {
    if (!entity.id || !entity.type || !entity.canonical_name) {
      throw new Error(`entity ${entity.path} is missing id, type, or canonical_name`);
    }
  }

  const engrams = engramFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    const claim = bodyOf(body).trim();
    if (!claim) throw new Error(`engram ${path} has no claim body`);
    return {
      path,
      id: str(fields, "id"),
      kind: str(fields, "kind", "fact"),
      claim,
      subject_id: optStr(fields, "subject_id"),
      predicate: optStr(fields, "predicate"),
      object_text: optStr(fields, "object_text"),
      object_id: optStr(fields, "object_id"),
      valid_from: num(fields, "valid_from"),
      valid_to: num(fields, "valid_to"),
      event_at: num(fields, "event_at"),
      confidence: num(fields, "confidence", 1) ?? 1,
      origin: str(fields, "origin", "stated"),
      polarity: str(fields, "polarity", "positive"),
      status: str(fields, "status", "active"),
      superseded_by: optStr(fields, "superseded_by"),
      thread_id: optStr(fields, "thread_id"),
      extraction_run_id: optStr(fields, "extraction_run_id"),
      salience: num(fields, "salience"),
      stability: num(fields, "stability"),
      last_accessed_at: num(fields, "last_accessed_at"),
      created_at: num(fields, "created_at", Date.now()) ?? Date.now(),
      updated_at: num(fields, "updated_at", Date.now()) ?? Date.now(),
      relation: str(fields, "relation", "source"),
      evidence: arr(fields, "evidence"),
    };
  });
  for (const engram of engrams) {
    if (!engram.id) throw new Error(`engram ${engram.path} has no id`);
  }

  const threads = threadFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    const links = arr(fields, "links").map((link) => {
      const [relation, target_kind, ...rest] = link.split(":");
      if (!relation || !target_kind || rest.length === 0) {
        throw new Error(`bad thread link in ${path}: ${link}`);
      }
      return { relation, target_kind, target_id: rest.join(":") };
    });
    return {
      path,
      id: str(fields, "id"),
      slug: str(fields, "slug"),
      title: str(fields, "title"),
      goal: optStr(fields, "goal"),
      intent: optStr(fields, "intent"),
      status: str(fields, "status", "active"),
      status_reason: optStr(fields, "status_reason"),
      next_action: optStr(fields, "next_action"),
      outcome: optStr(fields, "outcome"),
      parent_id: optStr(fields, "parent_id"),
      supersedes_id: optStr(fields, "supersedes_id"),
      salience: num(fields, "salience"),
      origin: str(fields, "origin", "user"),
      confirmed: bool(fields, "confirmed", true) ? 1 : 0,
      opened_at: num(fields, "opened_at", Date.now()) ?? Date.now(),
      last_touched_at: num(fields, "last_touched_at", Date.now()) ?? Date.now(),
      stale_at: num(fields, "stale_at"),
      closed_at: num(fields, "closed_at"),
      links,
      body,
    };
  });
  for (const thread of threads) {
    if (!thread.id || !thread.slug) throw new Error(`thread ${thread.path} is missing id or slug`);
  }

  const decisions = decisionFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    return {
      path,
      id: str(fields, "id"),
      engram_id: str(fields, "engram_id"),
      thread_id: optStr(fields, "thread_id"),
      statement: bodyOf(body).trim(),
      rationale: optStr(fields, "rationale"),
      alternatives: arr(fields, "alternatives"),
      status: str(fields, "status", "active"),
      decided_at: num(fields, "decided_at", Date.now()) ?? Date.now(),
      reversible_until: num(fields, "reversible_until"),
      trace_id: optStr(fields, "trace_id"),
      superseded_by: optStr(fields, "superseded_by"),
    };
  });

  const core = coreFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    return {
      path,
      id: str(fields, "id"),
      section: str(fields, "section"),
      label: optStr(fields, "label"),
      content: bodyOf(body).trim(),
      origin: str(fields, "origin", "stated"),
      polarity: str(fields, "polarity", "positive"),
      confidence: num(fields, "confidence"),
      status: str(fields, "status", "active"),
      superseded_by: optStr(fields, "superseded_by"),
      pinned: bool(fields, "pinned") ? 1 : 0,
      first_seen: num(fields, "first_seen"),
      last_confirmed: num(fields, "last_confirmed"),
      thread_id: optStr(fields, "thread_id"),
      support_count: num(fields, "support_count"),
      links: arr(fields, "links").map((link) => {
        const colon = link.indexOf(":");
        if (colon < 1) throw new Error(`bad core link in ${path}: ${link}`);
        return { kind: link.slice(0, colon), target: link.slice(colon + 1) };
      }),
    };
  });

  return { files, entities, threads, engrams, decisions, core };
}

export function reindexFromVault(
  db: BrainDb,
  vault: Vault,
  options: { force?: boolean } = {},
): ReindexReport {
  const records = readVaultRecords(vault);
  const { entities, threads, engrams, decisions, core, files } = records;

  const indexed =
    tableCount(db, "entity") +
    tableCount(db, "thread") +
    tableCount(db, "engram") +
    tableCount(db, "decision") +
    tableCount(db, "core_entry");
  if (files === 0 && indexed > 0 && !options.force) {
    throw new Error(
      `vault ${vault.root} has no curated records but the index holds ${indexed}; refusing to erase it (use --force)`,
    );
  }

  const report: ReindexReport = {
    threads: 0,
    engrams: 0,
    evidence: 0,
    decisions: 0,
    core: 0,
    coreLinks: 0,
    threadLinks: 0,
    entities: 0,
    entityAliases: 0,
    entitiesRemoved: 0,
    files,
  };

  const traceExists = db.prepare("SELECT id FROM trace WHERE id = ?");
  const missingEvidence: string[] = [];
  for (const engram of engrams) {
    for (const traceId of engram.evidence) {
      if (!traceExists.get(traceId)) missingEvidence.push(`${engram.id} -> ${traceId}`);
    }
  }
  if (missingEvidence.length > 0) {
    throw new Error(
      `vault references ${missingEvidence.length} missing trace(s); refusing to rebuild:\n  ${missingEvidence
        .slice(0, 10)
        .join("\n  ")}`,
    );
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("PRAGMA defer_foreign_keys = ON");
    db.exec(`
      DELETE FROM core_link;
      DELETE FROM thread_link;
      DELETE FROM decision;
      DELETE FROM engram_evidence;
      DELETE FROM engram;
      DELETE FROM core_entry;
      DELETE FROM thread;
    `);

    const upsertEntity = db.prepare(
      `INSERT INTO entity (
         id, type, canonical_name, normalized, summary, status, merged_into,
         first_seen, last_seen, mention_count, salience
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)
       ON CONFLICT(id) DO UPDATE SET
         type = excluded.type,
         canonical_name = excluded.canonical_name,
         normalized = excluded.normalized,
         summary = excluded.summary,
         status = excluded.status,
         merged_into = excluded.merged_into,
         first_seen = excluded.first_seen`,
    );
    const deleteAliases = db.prepare("DELETE FROM entity_alias WHERE entity_id = ?");
    const insertAlias = db.prepare(
      `INSERT OR IGNORE INTO entity_alias (entity_id, alias, normalized, source, confidence, created_at)
       VALUES (?, ?, ?, 'vault', 1, ?)`,
    );
    for (const entity of entities) {
      upsertEntity.run(
        entity.id,
        entity.type,
        entity.canonical_name,
        entity.normalized,
        entity.summary,
        entity.status,
        entity.merged_into,
        entity.first_seen,
      );
      deleteAliases.run(entity.id);
      for (const alias of entity.aliases) {
        insertAlias.run(entity.id, alias, normalizeName(alias), Date.now());
        report.entityAliases += 1;
      }
      report.entities += 1;
    }

    const vaultIds = new Set(entities.map((entity) => entity.id));
    for (const row of db.prepare("SELECT id FROM entity").all() as Array<{ id: string }>) {
      if (vaultIds.has(row.id)) continue;
      const refs = db
        .prepare(
          `SELECT EXISTS(SELECT 1 FROM entity_mention WHERE entity_id = ?)
             OR EXISTS(SELECT 1 FROM engram WHERE subject_id = ?)
             OR EXISTS(SELECT 1 FROM engram WHERE object_id = ?)
             OR EXISTS(SELECT 1 FROM entity_link WHERE left_id = ?)
             OR EXISTS(SELECT 1 FROM entity_link WHERE right_id = ?) AS n`,
        )
        .get(row.id, row.id, row.id, row.id, row.id) as { n: number };
      if (refs.n > 0) continue;
      db.prepare("DELETE FROM entity_alias WHERE entity_id = ?").run(row.id);
      db.prepare("DELETE FROM entity_candidate WHERE left_id = ? OR right_id = ?").run(row.id, row.id);
      db.prepare("DELETE FROM entity WHERE id = ?").run(row.id);
      report.entitiesRemoved += 1;
    }

    const insertThread = db.prepare(
      `INSERT INTO thread (
         id, slug, title, goal, intent, status, status_reason, next_action, outcome,
         parent_id, supersedes_id, salience, origin, confirmed, opened_at, last_touched_at,
         stale_at, closed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const thread of threads) {
      insertThread.run(
        thread.id,
        thread.slug,
        thread.title,
        thread.goal,
        thread.intent,
        thread.status,
        thread.status_reason,
        thread.next_action,
        thread.outcome,
        thread.parent_id,
        thread.supersedes_id,
        thread.salience,
        thread.origin,
        thread.confirmed,
        thread.opened_at,
        thread.last_touched_at,
        thread.stale_at,
        thread.closed_at,
      );
      report.threads += 1;
    }

    const insertThreadLink = db.prepare(
      `INSERT OR IGNORE INTO thread_link (thread_id, relation, target_kind, target_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const thread of threads) {
      for (const link of thread.links) {
        insertThreadLink.run(thread.id, link.relation, link.target_kind, link.target_id, thread.last_touched_at);
        report.threadLinks += 1;
      }
    }

    const insertCore = db.prepare(
      `INSERT INTO core_entry (
         id, section, label, content, origin, polarity, confidence, status, superseded_by,
         pinned, first_seen, last_confirmed, thread_id, support_count
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of core) {
      if (!entry.id || !entry.section || !entry.content) {
        throw new Error(`core entry ${entry.path} is missing id, section, or content`);
      }
      insertCore.run(
        entry.id,
        entry.section,
        entry.label,
        entry.content,
        entry.origin,
        entry.polarity,
        entry.confidence,
        entry.status,
        entry.superseded_by,
        entry.pinned,
        entry.first_seen,
        entry.last_confirmed,
        entry.thread_id,
        entry.support_count,
      );
      report.core += 1;
    }

    const insertCoreLink = db.prepare(
      `INSERT OR IGNORE INTO core_link (core_id, kind, target, as_of) VALUES (?, ?, ?, ?)`,
    );
    for (const entry of core) {
      for (const link of entry.links) {
        insertCoreLink.run(entry.id, link.kind, link.target, entry.last_confirmed ?? entry.first_seen ?? Date.now());
        report.coreLinks += 1;
      }
    }

    const insertEngram = db.prepare(
      `INSERT INTO engram (
         id, kind, claim, subject_id, predicate, object_text, object_id, valid_from, valid_to,
         event_at, confidence, origin, polarity, status, superseded_by, thread_id,
         extraction_run_id, salience, stability, last_accessed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertEvidence = db.prepare(
      `INSERT OR IGNORE INTO engram_evidence (engram_id, trace_id, relation, as_of) VALUES (?, ?, ?, ?)`,
    );
    for (const engram of engrams) {
      insertEngram.run(
        engram.id,
        engram.kind,
        engram.claim,
        engram.subject_id,
        engram.predicate,
        engram.object_text,
        engram.object_id,
        engram.valid_from,
        engram.valid_to,
        engram.event_at,
        engram.confidence,
        engram.origin,
        engram.polarity,
        engram.status,
        engram.superseded_by,
        engram.thread_id,
        engram.extraction_run_id,
        engram.salience,
        engram.stability,
        engram.last_accessed_at,
        engram.created_at,
        engram.updated_at,
      );
      report.engrams += 1;
      for (const traceId of engram.evidence) {
        insertEvidence.run(engram.id, traceId, engram.relation, null);
        report.evidence += 1;
      }
    }

    const insertDecision = db.prepare(
      `INSERT INTO decision (
         id, engram_id, thread_id, statement, rationale, alternatives, status,
         decided_at, reversible_until, trace_id, superseded_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const decision of decisions) {
      if (!decision.id || !decision.engram_id || !decision.statement) {
        throw new Error(`decision ${decision.path} is missing id, engram_id, or statement`);
      }
      insertDecision.run(
        decision.id,
        decision.engram_id,
        decision.thread_id,
        decision.statement,
        decision.rationale,
        decision.alternatives.length > 0 ? JSON.stringify(decision.alternatives) : null,
        decision.status,
        decision.decided_at,
        decision.reversible_until,
        decision.trace_id,
        decision.superseded_by,
      );
      report.decisions += 1;
    }

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return report;
}

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  return value;
}

function sameValue(a: unknown, b: unknown): boolean {
  return normalize(a) === normalize(b);
}

function fieldDrift(
  kind: string,
  id: string,
  record: Record<string, unknown>,
  row: Record<string, unknown>,
  fields: string[],
): { kind: string; id: string; fields: string[] } | null {
  const changed = fields.filter((field) => !sameValue(record[field], row[field]));
  return changed.length > 0 ? { kind, id, fields: changed } : null;
}

function setDiff(expected: Set<string>, actual: Set<string>): boolean {
  if (expected.size !== actual.size) return true;
  for (const value of expected) if (!actual.has(value)) return true;
  return false;
}

export function vaultDrift(db: BrainDb, vault: Vault): DriftReport {
  const records = readVaultRecords(vault);
  const missingInIndex: string[] = [];
  const missingInVault: string[] = [];
  const mismatched: DriftReport["mismatched"] = [];
  const missingEvidence: string[] = [];

  const entityRows = new Map(
    (db.prepare("SELECT * FROM entity").all() as Array<Record<string, unknown>>).map((row) => [
      String(row.id),
      row,
    ]),
  );
  const aliasRows = new Map<string, Set<string>>();
  for (const row of db.prepare("SELECT entity_id, normalized FROM entity_alias").all() as Array<
    Record<string, unknown>
  >) {
    const id = String(row.entity_id);
    if (!aliasRows.has(id)) aliasRows.set(id, new Set());
    aliasRows.get(id)!.add(String(row.normalized));
  }
  for (const entity of records.entities) {
    const row = entityRows.get(entity.id);
    if (!row) {
      missingInIndex.push(`entity:${entity.id}`);
      continue;
    }
    const drift = fieldDrift("entity", entity.id, entity as unknown as Record<string, unknown>, row, [
      "type",
      "canonical_name",
      "normalized",
      "summary",
      "status",
      "merged_into",
      "first_seen",
    ]);
    const expectedAliases = new Set(entity.aliases.map((alias) => normalizeName(alias)));
    const actualAliases = aliasRows.get(entity.id) ?? new Set<string>();
    const fields = drift?.fields ?? [];
    if (setDiff(expectedAliases, actualAliases)) fields.push("aliases");
    if (fields.length > 0) mismatched.push({ kind: "entity", id: entity.id, fields });
    entityRows.delete(entity.id);
  }
  for (const id of entityRows.keys()) missingInVault.push(`entity:${id}`);

  const threadRows = new Map(
    (db.prepare("SELECT * FROM thread").all() as Array<Record<string, unknown>>).map((row) => [
      String(row.id),
      row,
    ]),
  );
  const threadLinks = new Map<string, Set<string>>();
  for (const row of db
    .prepare("SELECT thread_id, relation, target_kind, target_id FROM thread_link")
    .all() as Array<Record<string, unknown>>) {
    const id = String(row.thread_id);
    if (!threadLinks.has(id)) threadLinks.set(id, new Set());
    threadLinks.get(id)!.add(`${row.relation}|${row.target_kind}|${row.target_id}`);
  }
  for (const thread of records.threads) {
    const row = threadRows.get(thread.id);
    if (!row) {
      missingInIndex.push(`thread:${thread.id}`);
      continue;
    }
    const drift = fieldDrift("thread", thread.id, thread as unknown as Record<string, unknown>, row, [
      "slug",
      "title",
      "goal",
      "intent",
      "status",
      "status_reason",
      "next_action",
      "outcome",
      "parent_id",
      "supersedes_id",
      "salience",
      "origin",
      "confirmed",
      "opened_at",
      "last_touched_at",
      "stale_at",
      "closed_at",
    ]);
    const expectedLinks = new Set(
      thread.links.map((link) => `${link.relation}|${link.target_kind}|${link.target_id}`),
    );
    const actualLinks = threadLinks.get(thread.id) ?? new Set<string>();
    const fields = drift?.fields ?? [];
    if (setDiff(expectedLinks, actualLinks)) fields.push("links");
    if (fields.length > 0) mismatched.push({ kind: "thread", id: thread.id, fields });
    threadRows.delete(thread.id);
  }
  for (const id of threadRows.keys()) missingInVault.push(`thread:${id}`);

  const engramRows = new Map(
    (db.prepare("SELECT * FROM engram").all() as Array<Record<string, unknown>>).map((row) => [
      String(row.id),
      row,
    ]),
  );
  const evidenceRows = new Map<string, Set<string>>();
  for (const row of db
    .prepare("SELECT engram_id, trace_id, relation FROM engram_evidence")
    .all() as Array<Record<string, unknown>>) {
    const id = String(row.engram_id);
    if (!evidenceRows.has(id)) evidenceRows.set(id, new Set());
    evidenceRows.get(id)!.add(`${row.trace_id}|${row.relation}`);
  }
  const traceExists = db.prepare("SELECT id FROM trace WHERE id = ?");
  for (const engram of records.engrams) {
    for (const traceId of engram.evidence) {
      if (!traceExists.get(traceId)) missingEvidence.push(`${engram.id} -> ${traceId}`);
    }
    const row = engramRows.get(engram.id);
    if (!row) {
      missingInIndex.push(`engram:${engram.id}`);
      continue;
    }
    const drift = fieldDrift("engram", engram.id, engram as unknown as Record<string, unknown>, row, [
      "kind",
      "claim",
      "subject_id",
      "predicate",
      "object_text",
      "object_id",
      "valid_from",
      "valid_to",
      "event_at",
      "confidence",
      "origin",
      "polarity",
      "status",
      "superseded_by",
      "thread_id",
      "extraction_run_id",
      "salience",
      "stability",
      "last_accessed_at",
      "created_at",
      "updated_at",
    ]);
    const expectedEvidence = new Set(engram.evidence.map((traceId) => `${traceId}|${engram.relation}`));
    const actualEvidence = evidenceRows.get(engram.id) ?? new Set<string>();
    const fields = drift?.fields ?? [];
    if (setDiff(expectedEvidence, actualEvidence)) fields.push("evidence");
    if (fields.length > 0) mismatched.push({ kind: "engram", id: engram.id, fields });
    engramRows.delete(engram.id);
  }
  for (const id of engramRows.keys()) missingInVault.push(`engram:${id}`);

  const decisionRows = new Map(
    (db.prepare("SELECT * FROM decision").all() as Array<Record<string, unknown>>).map((row) => [
      String(row.id),
      row,
    ]),
  );
  for (const decision of records.decisions) {
    const row = decisionRows.get(decision.id);
    if (!row) {
      missingInIndex.push(`decision:${decision.id}`);
      continue;
    }
    const drift = fieldDrift("decision", decision.id, decision as unknown as Record<string, unknown>, row, [
      "engram_id",
      "thread_id",
      "statement",
      "rationale",
      "status",
      "decided_at",
      "reversible_until",
      "trace_id",
      "superseded_by",
    ]);
    const fields = drift?.fields ?? [];
    const rowAlternatives = row.alternatives ? (JSON.parse(String(row.alternatives)) as string[]) : [];
    if (JSON.stringify(rowAlternatives) !== JSON.stringify(decision.alternatives)) fields.push("alternatives");
    if (fields.length > 0) mismatched.push({ kind: "decision", id: decision.id, fields });
    decisionRows.delete(decision.id);
  }
  for (const id of decisionRows.keys()) missingInVault.push(`decision:${id}`);

  const coreRows = new Map(
    (db.prepare("SELECT * FROM core_entry").all() as Array<Record<string, unknown>>).map((row) => [
      String(row.id),
      row,
    ]),
  );
  const coreLinks = new Map<string, Set<string>>();
  for (const row of db.prepare("SELECT core_id, kind, target FROM core_link").all() as Array<
    Record<string, unknown>
  >) {
    const id = String(row.core_id);
    if (!coreLinks.has(id)) coreLinks.set(id, new Set());
    coreLinks.get(id)!.add(`${row.kind}|${row.target}`);
  }
  for (const entry of records.core) {
    const row = coreRows.get(entry.id);
    if (!row) {
      missingInIndex.push(`core:${entry.id}`);
      continue;
    }
    const drift = fieldDrift("core", entry.id, entry as unknown as Record<string, unknown>, row, [
      "section",
      "label",
      "content",
      "origin",
      "polarity",
      "confidence",
      "status",
      "superseded_by",
      "pinned",
      "first_seen",
      "last_confirmed",
      "thread_id",
      "support_count",
    ]);
    const expectedLinks = new Set(entry.links.map((link) => `${link.kind}|${link.target}`));
    const actualLinks = coreLinks.get(entry.id) ?? new Set<string>();
    const fields = drift?.fields ?? [];
    if (setDiff(expectedLinks, actualLinks)) fields.push("links");
    if (fields.length > 0) mismatched.push({ kind: "core", id: entry.id, fields });
    coreRows.delete(entry.id);
  }
  for (const id of coreRows.keys()) missingInVault.push(`core:${id}`);

  const index = {
    entities: (db.prepare("SELECT COUNT(*) AS n FROM entity").get() as { n: number }).n,
    threads: (db.prepare("SELECT COUNT(*) AS n FROM thread").get() as { n: number }).n,
    engrams: (db.prepare("SELECT COUNT(*) AS n FROM engram").get() as { n: number }).n,
    decisions: (db.prepare("SELECT COUNT(*) AS n FROM decision").get() as { n: number }).n,
    core: (db.prepare("SELECT COUNT(*) AS n FROM core_entry").get() as { n: number }).n,
  };

  return {
    files: records.files,
    vault: {
      entities: records.entities.length,
      threads: records.threads.length,
      engrams: records.engrams.length,
      decisions: records.decisions.length,
      core: records.core.length,
    },
    index,
    inSync:
      missingInIndex.length === 0 &&
      missingInVault.length === 0 &&
      mismatched.length === 0 &&
      missingEvidence.length === 0,
    missingInIndex: missingInIndex.sort(),
    missingInVault: missingInVault.sort(),
    mismatched: mismatched.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)),
    missingEvidence: missingEvidence.sort(),
  };
}
