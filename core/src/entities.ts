import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import { findEngram, writeEngramVault } from "./memory.js";
import { writeMarkdown, type Vault } from "./vault.js";

export interface EntityRow {
  id: string;
  type: string;
  canonical_name: string;
  normalized: string;
  summary: string | null;
  status: string;
  merged_into: string | null;
  first_seen: number | null;
  last_seen: number | null;
  mention_count: number;
  salience: number | null;
}

export interface EntityAliasRow {
  entity_id: string;
  alias: string;
  normalized: string;
  source: string;
  confidence: number | null;
  created_at: number | null;
}

export interface EntityMentionRow {
  id: number;
  entity_id: string;
  trace_id: string | null;
  engram_id: string | null;
  surface: string;
  start: number | null;
  end: number | null;
  method: string;
  confidence: number | null;
  created_at: number;
}

export function normalizeEntity(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function entityVaultPath(row: EntityRow): string {
  return `entities/${row.type}/${row.id}.md`;
}

export function entityAliases(db: BrainDb, entityId: string): string[] {
  return (
    db
      .prepare("SELECT alias FROM entity_alias WHERE entity_id = ? ORDER BY alias")
      .all(entityId) as Array<{ alias: string }>
  ).map((row) => row.alias);
}

export function writeEntityVault(vault: Vault, row: EntityRow, aliases: string[]): void {
  writeMarkdown(
    vault,
    entityVaultPath(row),
    [
      ["id", row.id],
      ["type", row.type],
      ["canonical_name", row.canonical_name],
      ["normalized", row.normalized],
      ["status", row.status],
      ["merged_into", row.merged_into],
      ["first_seen", row.first_seen],
      ["aliases", aliases],
    ],
    row.summary ?? "",
  );
}

function insertEntity(db: BrainDb, row: EntityRow): void {
  db.prepare(
    `INSERT INTO entity (
       id, type, canonical_name, normalized, summary, status, merged_into,
       first_seen, last_seen, mention_count, salience
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.type,
    row.canonical_name,
    row.normalized,
    row.summary,
    row.status,
    row.merged_into,
    row.first_seen,
    row.last_seen,
    row.mention_count,
    row.salience,
  );
}

export function createEntity(
  db: BrainDb,
  input: { type: string; canonicalName: string; summary?: string | null; fresh?: boolean },
  vault?: Vault | null,
): { id: string; created: boolean } {
  const type = input.type.trim();
  const name = input.canonicalName.trim();
  if (!type) throw new Error("entity type is required");
  if (!name) throw new Error("entity name is required");
  const normalized = normalizeEntity(name);
  if (!input.fresh) {
    const existing = db
      .prepare("SELECT * FROM entity WHERE normalized = ? AND type = ? AND status = 'active' ORDER BY first_seen LIMIT 2")
      .all(normalized, type) as EntityRow[];
    if (existing.length > 1) {
      throw new Error(`multiple ${type} entities match "${name}"; use an id`);
    }
    if (existing.length === 1) return { id: existing[0].id, created: false };
  }
  const id = input.fresh
    ? shortId("ent", type, normalized, String(Date.now()), String(Math.random()))
    : shortId("ent", type, normalized);
  const existingId = db.prepare("SELECT id FROM entity WHERE id = ?").get(id) as { id: string } | undefined;
  if (existingId) {
    if (!input.fresh) return { id, created: false };
    throw new Error(`entity id collision: ${id}`);
  }
  const row: EntityRow = {
    id,
    type,
    canonical_name: name,
    normalized,
    summary: input.summary ?? null,
    status: "active",
    merged_into: null,
    first_seen: Date.now(),
    last_seen: null,
    mention_count: 0,
    salience: null,
  };
  if (vault) writeEntityVault(vault, row, []);
  insertEntity(db, row);
  return { id, created: true };
}

export function getEntity(db: BrainDb, id: string): EntityRow | null {
  return (db.prepare("SELECT * FROM entity WHERE id = ?").get(id) as EntityRow | undefined) ?? null;
}

export function findEntity(db: BrainDb, ref: string): EntityRow | null {
  const exact = getEntity(db, ref);
  if (exact) return exact;
  const byId = db
    .prepare("SELECT * FROM entity WHERE id LIKE ? ORDER BY first_seen LIMIT 2")
    .all(`${ref}%`) as EntityRow[];
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) throw new Error(`ambiguous entity id prefix: ${ref}`);

  const normalized = normalizeEntity(ref);
  const byName = db
    .prepare("SELECT * FROM entity WHERE normalized = ? AND status IN ('active', 'merged') ORDER BY first_seen LIMIT 2")
    .all(normalized) as EntityRow[];
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`multiple entities match "${ref}"; use an id`);

  const byAlias = db
    .prepare(
      `SELECT e.* FROM entity e
         JOIN entity_alias a ON a.entity_id = e.id
        WHERE a.normalized = ? AND e.status IN ('active', 'merged')
        ORDER BY e.first_seen LIMIT 2`,
    )
    .all(normalized) as EntityRow[];
  if (byAlias.length === 1) return byAlias[0];
  if (byAlias.length > 1) throw new Error(`alias "${ref}" matches multiple entities; use an id`);
  return null;
}

export function resolveEntity(db: BrainDb, ref: string): EntityRow {
  let row = findEntity(db, ref);
  if (!row) throw new Error(`unknown entity: ${ref}`);
  const seen = new Set<string>();
  while (row.status === "merged" && row.merged_into) {
    if (seen.has(row.id)) throw new Error(`entity merge cycle at ${row.id}`);
    seen.add(row.id);
    const next = getEntity(db, row.merged_into);
    if (!next) throw new Error(`entity ${row.id} points at missing ${row.merged_into}`);
    row = next;
  }
  return row;
}

export function listEntities(
  db: BrainDb,
  options: { type?: string; status?: string; limit?: number } = {},
): EntityRow[] {
  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (options.type) {
    conditions.push("type = ?");
    params.push(options.type);
  }
  if (options.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }
  params.push(options.limit ?? 50);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return db
    .prepare(`SELECT * FROM entity ${where} ORDER BY mention_count DESC, canonical_name LIMIT ?`)
    .all(...params) as EntityRow[];
}

export function addEntityAlias(
  db: BrainDb,
  ref: string,
  alias: string,
  options: { source?: string; confidence?: number } = {},
  vault?: Vault | null,
): { entity: EntityRow; created: boolean } {
  const entity = resolveEntity(db, ref);
  const text = alias.trim();
  if (!text) throw new Error("alias is required");
  const normalized = normalizeEntity(text);
  if (normalized === entity.normalized) return { entity, created: false };
  const named = db
    .prepare("SELECT * FROM entity WHERE normalized = ? AND id != ? AND status = 'active'")
    .get(normalized, entity.id) as EntityRow | undefined;
  if (named) throw new Error(`alias "${alias}" is the name of ${named.canonical_name} (${named.id})`);
  const conflict = db
    .prepare(
      `SELECT e.* FROM entity e
         JOIN entity_alias a ON a.entity_id = e.id
        WHERE a.normalized = ? AND e.id != ? AND e.status = 'active'`,
    )
    .get(normalized, entity.id) as EntityRow | undefined;
  if (conflict) throw new Error(`alias "${alias}" already belongs to ${conflict.canonical_name} (${conflict.id})`);
  const existing = db
    .prepare("SELECT 1 AS ok FROM entity_alias WHERE entity_id = ? AND normalized = ?")
    .get(entity.id, normalized);
  if (existing) return { entity, created: false };
  const aliases = [...entityAliases(db, entity.id), text].sort();
  if (vault) writeEntityVault(vault, entity, aliases);
  db.prepare(
    "INSERT INTO entity_alias (entity_id, alias, normalized, source, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(entity.id, text, normalized, options.source ?? "manual", options.confidence ?? 1, Date.now());
  return { entity, created: true };
}

function setEntityFields(db: BrainDb, row: EntityRow, vault: Vault | null, aliases?: string[]): void {
  if (vault) writeEntityVault(vault, row, aliases ?? entityAliases(db, row.id));
  db.prepare("UPDATE entity SET status = ?, merged_into = ? WHERE id = ?").run(row.status, row.merged_into, row.id);
}

export function mergeEntity(
  db: BrainDb,
  sourceRef: string,
  targetRef: string,
  vault?: Vault | null,
): { source: EntityRow; target: EntityRow } {
  const source = findEntity(db, sourceRef);
  if (!source) throw new Error(`unknown entity: ${sourceRef}`);
  if (source.status === "merged") throw new Error(`entity ${source.id} is already merged`);
  const target = resolveEntity(db, targetRef);
  if (target.id === source.id) throw new Error("an entity cannot merge into itself");
  const updated: EntityRow = { ...source, status: "merged", merged_into: target.id };
  setEntityFields(db, updated, vault ?? null);
  db.prepare(
    "UPDATE entity_candidate SET status = 'stale', resolved_at = ? WHERE status = 'pending' AND (left_id = ? OR right_id = ?)",
  ).run(Date.now(), source.id, source.id);
  return { source: updated, target };
}

export function unmergeEntity(db: BrainDb, ref: string, vault?: Vault | null): EntityRow {
  const source = findEntity(db, ref);
  if (!source) throw new Error(`unknown entity: ${ref}`);
  if (source.status !== "merged") throw new Error(`entity ${source.id} is not merged`);
  const updated: EntityRow = { ...source, status: "active", merged_into: null };
  setEntityFields(db, updated, vault ?? null);
  return updated;
}

export function entityEngrams(db: BrainDb, entityId: string, limit = 50) {
  return db
    .prepare(
      `SELECT * FROM engram WHERE subject_id = ? OR object_id = ?
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(entityId, entityId, limit) as Array<Record<string, unknown>>;
}

export function entityMentions(db: BrainDb, entityId: string, limit = 50): EntityMentionRow[] {
  return db
    .prepare("SELECT * FROM entity_mention WHERE entity_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(entityId, limit) as EntityMentionRow[];
}

export function linkEngramEntity(
  db: BrainDb,
  engramRef: string,
  entityRef: string,
  role: "subject" | "object",
  vault?: Vault | null,
): { engramId: string; entityId: string } {
  const entity = resolveEntity(db, entityRef);
  const engram = findEngram(db, engramRef);
  if (!engram) throw new Error(`unknown engram: ${engramRef}`);
  const now = Date.now();
  const updated = {
    ...engram,
    subject_id: role === "subject" ? entity.id : engram.subject_id,
    object_id: role === "object" ? entity.id : engram.object_id,
    updated_at: now,
  };
  if (vault) writeEngramVault(vault, updated, engram.evidence);
  db.prepare("UPDATE engram SET subject_id = ?, object_id = ?, updated_at = ? WHERE id = ?").run(
    updated.subject_id,
    updated.object_id,
    updated.updated_at,
    engram.id,
  );
  const mention = db
    .prepare("SELECT 1 AS ok FROM entity_mention WHERE entity_id = ? AND engram_id = ? AND method = 'manual'")
    .get(entity.id, engram.id);
  if (!mention) {
    db.prepare(
      `INSERT INTO entity_mention (entity_id, trace_id, engram_id, surface, "start", "end", method, confidence, created_at)
       VALUES (?, NULL, ?, ?, NULL, NULL, 'manual', 1, ?)`,
    ).run(entity.id, engram.id, entity.canonical_name, now);
  }
  db.prepare("UPDATE entity SET last_seen = ?, mention_count = mention_count + ? WHERE id = ?").run(
    now,
    mention ? 0 : 1,
    entity.id,
  );
  return { engramId: engram.id, entityId: entity.id };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scanEntityMentions(
  db: BrainDb,
  ref: string | null,
  options: { limit?: number } = {},
): { entities: number; traces: number; mentions: number } {
  const entities = ref
    ? [resolveEntity(db, ref)]
    : (db.prepare("SELECT * FROM entity WHERE status = 'active' ORDER BY canonical_name").all() as EntityRow[]);
  const mergedAliases = new Map<string, string[]>();
  for (const row of db
    .prepare(
      `WITH RECURSIVE chain(id, root) AS (
         SELECT id, id FROM entity WHERE status = 'active'
         UNION ALL
         SELECT e.id, c.root FROM entity e JOIN chain c ON e.merged_into = c.id
       )
       SELECT chain.root AS root, a.alias AS alias
         FROM entity_alias a JOIN chain ON chain.id = a.entity_id`,
    )
    .all() as Array<{ root: string; alias: string }>) {
    if (!mergedAliases.has(row.root)) mergedAliases.set(row.root, []);
    mergedAliases.get(row.root)!.push(row.alias);
  }
  const limit = options.limit ?? 5000;
  const traces = db
    .prepare("SELECT id, user_text FROM trace WHERE kind = 'conversation' AND user_text != '' ORDER BY started_at DESC LIMIT ?")
    .all(limit) as Array<{ id: string; user_text: string }>;
  const exists = db.prepare(
    "SELECT 1 AS ok FROM entity_mention WHERE entity_id = ? AND trace_id = ? AND surface = ? AND method = 'alias'",
  );
  const insert = db.prepare(
    `INSERT INTO entity_mention (entity_id, trace_id, engram_id, surface, "start", "end", method, confidence, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, 'alias', 1, ?)`,
  );
  let mentions = 0;
  for (const entity of entities) {
    const names = [
      ...new Set([entity.canonical_name, ...entityAliases(db, entity.id), ...(mergedAliases.get(entity.id) ?? [])]),
    ];
    const patterns = names
      .map((name) => ({ name, re: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, "giu") }))
      .filter((entry) => entry.name.trim().length > 0);
    let added = 0;
    let latest = 0;
    for (const trace of traces) {
      const found: Array<{ surface: string; start: number; end: number }> = [];
      for (const pattern of patterns) {
        pattern.re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.re.exec(trace.user_text)) !== null) {
          found.push({ surface: match[0], start: match.index, end: match.index + match[0].length });
        }
      }
      found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
      const kept: Array<{ surface: string; start: number; end: number }> = [];
      for (const match of found) {
        if (kept.some((other) => match.start < other.end && other.start < match.end)) continue;
        kept.push(match);
      }
      for (const match of kept) {
        if (exists.get(entity.id, trace.id, match.surface)) continue;
        insert.run(entity.id, trace.id, match.surface, match.start, match.end, Date.now());
        added += 1;
        mentions += 1;
        latest = Math.max(latest, Date.now());
      }
    }
    if (added > 0) {
      db.prepare("UPDATE entity SET last_seen = ?, mention_count = mention_count + ? WHERE id = ?").run(
        latest,
        added,
        entity.id,
      );
    }
  }
  return { entities: entities.length, traces: traces.length, mentions };
}
