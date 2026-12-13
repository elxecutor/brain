import type { BrainDb } from "./db.js";
import { digest, shortId } from "./ids.js";
import { upsertTrace } from "./trace.js";
import { writeMarkdown, type Vault } from "./vault.js";

export function normalizeClaim(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export interface EngramInput {
  claim: string;
  kind?: string;
  subjectId?: string | null;
  predicate?: string | null;
  objectText?: string | null;
  objectId?: string | null;
  eventAt?: number | null;
  confidence?: number;
  origin?: string;
  polarity?: string;
  status?: string;
  threadId?: string | null;
  salience?: number | null;
  evidence?: string[];
  relation?: string;
  extractionRunId?: string | null;
}

export interface EngramRow {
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
}

export function engramVaultPath(row: Pick<EngramRow, "id" | "created_at">): string {
  const date = new Date(row.created_at);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `engrams/${year}/${month}/${row.id}.md`;
}

export function writeEngramVault(vault: Vault, row: EngramRow, evidence: string[], relation = "source"): void {
  writeMarkdown(
    vault,
    engramVaultPath(row),
    [
      ["id", row.id],
      ["kind", row.kind],
      ["subject_id", row.subject_id],
      ["predicate", row.predicate],
      ["object_text", row.object_text],
      ["object_id", row.object_id],
      ["valid_from", row.valid_from],
      ["valid_to", row.valid_to],
      ["event_at", row.event_at],
      ["confidence", row.confidence],
      ["origin", row.origin],
      ["polarity", row.polarity],
      ["status", row.status],
      ["superseded_by", row.superseded_by],
      ["thread_id", row.thread_id],
      ["extraction_run_id", row.extraction_run_id],
      ["salience", row.salience],
      ["stability", row.stability],
      ["last_accessed_at", row.last_accessed_at],
      ["created_at", row.created_at],
      ["updated_at", row.updated_at],
      ["relation", relation],
      ["evidence", evidence],
    ],
    row.claim,
  );
}

export function manualEvidenceTrace(db: BrainDb, claim: string): string {
  const now = Date.now();
  const sourceId = shortId("src", "manual", "manual");
  db.prepare(
    `INSERT INTO source (id, kind, host, external_id, project, started_at, imported_at, meta)
     VALUES (?, 'manual', 'manual', 'manual', NULL, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(sourceId, now, now, JSON.stringify({ label: "manual capture" }));
  const externalId = `manual:${digest(normalizeClaim(claim)).slice(0, 24)}`;
  return upsertTrace(db, {
    sourceId,
    sessionId: "manual",
    externalId,
    userText: claim.trim(),
    startedAt: now,
    kind: "imported",
  });
}

function requireTrace(db: BrainDb, traceId: string): void {
  const row = db.prepare("SELECT id FROM trace WHERE id = ?").get(traceId);
  if (!row) throw new Error(`unknown trace: ${traceId}`);
}

export function addEngram(
  db: BrainDb,
  input: EngramInput,
  vault?: Vault | null,
): { id: string; created: boolean; evidence: string[] } {
  const claim = input.claim.trim();
  if (!claim) throw new Error("claim is required");
  const kind = input.kind ?? "fact";
  const subjectId = input.subjectId ?? null;
  const predicate = input.predicate ?? null;
  const objectText = input.objectText ?? null;
  const id = shortId("eng", kind, normalizeClaim(claim), subjectId ?? "", predicate ?? "", objectText ?? "");
  const existing = db.prepare("SELECT * FROM engram WHERE id = ?").get(id) as EngramRow | undefined;

  const supplied = (input.evidence ?? []).filter((value) => value.trim().length > 0);
  for (const traceId of supplied) requireTrace(db, traceId);

  const relation = input.relation ?? "source";
  const prior = existing
    ? (
        db
          .prepare("SELECT trace_id FROM engram_evidence WHERE engram_id = ? ORDER BY relation, trace_id")
          .all(id) as Array<{ trace_id: string }>
      ).map((entry) => entry.trace_id)
    : [];
  const evidence = existing
    ? [...new Set([...prior, ...supplied])]
    : supplied.length > 0
      ? supplied
      : [manualEvidenceTrace(db, claim)];
  const now = Date.now();

  const row: EngramRow = existing ?? {
    id,
    kind,
    claim,
    subject_id: subjectId,
    predicate,
    object_text: objectText,
    object_id: input.objectId ?? null,
    valid_from: null,
    valid_to: null,
    event_at: input.eventAt ?? null,
    confidence: input.confidence ?? 1,
    origin: input.origin ?? "stated",
    polarity: input.polarity ?? "positive",
    status: input.status ?? "active",
    superseded_by: null,
    thread_id: input.threadId ?? null,
    extraction_run_id: input.extractionRunId ?? null,
    salience: input.salience ?? null,
    stability: null,
    last_accessed_at: null,
    created_at: now,
    updated_at: now,
  };
  if (existing) row.updated_at = now;

  if (vault) writeEngramVault(vault, row, evidence, relation);

  if (!existing) {
    db.prepare(
      `INSERT INTO engram (
         id, kind, claim, subject_id, predicate, object_text, object_id, valid_from, valid_to,
         event_at, confidence, origin, polarity, status, superseded_by, thread_id,
         extraction_run_id, salience, stability, last_accessed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.kind,
      row.claim,
      row.subject_id,
      row.predicate,
      row.object_text,
      row.object_id,
      row.valid_from,
      row.valid_to,
      row.event_at,
      row.confidence,
      row.origin,
      row.polarity,
      row.status,
      row.superseded_by,
      row.thread_id,
      row.extraction_run_id,
      row.salience,
      row.stability,
      row.last_accessed_at,
      row.created_at,
      row.updated_at,
    );
  } else {
    db.prepare("UPDATE engram SET updated_at = ? WHERE id = ?").run(row.updated_at, row.id);
  }

  const link = db.prepare(
    `INSERT OR IGNORE INTO engram_evidence (engram_id, trace_id, relation, as_of)
     VALUES (?, ?, ?, ?)`,
  );
  for (const traceId of evidence) link.run(id, traceId, relation, now);

  return { id, created: !existing, evidence };
}

export function getEngram(db: BrainDb, id: string): (EngramRow & { evidence: string[] }) | null {
  const row = db.prepare("SELECT * FROM engram WHERE id = ?").get(id) as EngramRow | undefined;
  if (!row) return null;
  const evidence = (
    db.prepare("SELECT trace_id FROM engram_evidence WHERE engram_id = ? ORDER BY relation, trace_id").all(id) as Array<{
      trace_id: string;
    }>
  ).map((entry) => entry.trace_id);
  return { ...row, evidence };
}

export function listEngrams(
  db: BrainDb,
  options: { threadId?: string | null; status?: string; kind?: string; origin?: string; limit?: number } = {},
): EngramRow[] {
  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (options.threadId !== undefined) {
    conditions.push(options.threadId === null ? "thread_id IS NULL" : "thread_id = ?");
    if (options.threadId !== null) params.push(options.threadId);
  }
  if (options.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }
  if (options.kind) {
    conditions.push("kind = ?");
    params.push(options.kind);
  }
  if (options.origin) {
    conditions.push("origin = ?");
    params.push(options.origin);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(options.limit ?? 20);
  return db
    .prepare(`SELECT * FROM engram ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params) as EngramRow[];
}

export function findEngram(db: BrainDb, ref: string): (EngramRow & { evidence: string[] }) | null {
  const exact = getEngram(db, ref);
  if (exact) return exact;
  const matches = db
    .prepare("SELECT id FROM engram WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2")
    .all(`${ref}%`) as Array<{ id: string }>;
  return matches.length === 1 ? getEngram(db, matches[0].id) : null;
}

export function setEngramStatus(
  db: BrainDb,
  ref: string,
  status: string,
  vault?: Vault | null,
  supersededBy: string | null = null,
): EngramRow {
  const engram = findEngram(db, ref);
  if (!engram) throw new Error(`unknown engram: ${ref}`);
  if (supersededBy) {
    const target = getEngram(db, supersededBy);
    if (!target) throw new Error(`unknown superseding engram: ${supersededBy}`);
    if (target.id === engram.id) throw new Error("an engram cannot supersede itself");
  }
  const updated = { ...engram, status, superseded_by: supersededBy, updated_at: Date.now() };
  if (vault) writeEngramVault(vault, updated, engram.evidence);
  db.prepare("UPDATE engram SET status = ?, superseded_by = ?, updated_at = ? WHERE id = ?").run(
    status,
    supersededBy,
    updated.updated_at,
    engram.id,
  );
  const { evidence: _evidence, ...row } = updated;
  return row;
}

export function attachEngramThread(
  db: BrainDb,
  ref: string,
  threadId: string,
  vault?: Vault | null,
): { id: string; changed: boolean; previous: string | null } {
  const engram = findEngram(db, ref);
  if (!engram) throw new Error(`unknown engram: ${ref}`);
  if (engram.thread_id === threadId) return { id: engram.id, changed: false, previous: engram.thread_id };
  const updated = { ...engram, thread_id: threadId, updated_at: Date.now() };
  if (vault) writeEngramVault(vault, updated, engram.evidence);
  db.prepare("UPDATE engram SET thread_id = ?, updated_at = ? WHERE id = ?").run(
    threadId,
    updated.updated_at,
    engram.id,
  );
  return { id: engram.id, changed: true, previous: engram.thread_id };
}

export interface CoreInput {
  section: string;
  content: string;
  label?: string | null;
  origin?: string;
  polarity?: string;
  confidence?: number;
  status?: string;
  pinned?: boolean;
  threadId?: string | null;
  supportCount?: number | null;
}

export interface CoreRow {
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
}

export function coreVaultPath(row: Pick<CoreRow, "id" | "section">): string {
  const section = row.section.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase() || "misc";
  return `core/${section}/${row.id}.md`;
}

export function writeCoreVault(vault: Vault, row: CoreRow, links: string[]): void {
  writeMarkdown(
    vault,
    coreVaultPath(row),
    [
      ["id", row.id],
      ["section", row.section],
      ["label", row.label],
      ["origin", row.origin],
      ["polarity", row.polarity],
      ["confidence", row.confidence],
      ["status", row.status],
      ["superseded_by", row.superseded_by],
      ["pinned", row.pinned === 1],
      ["first_seen", row.first_seen],
      ["last_confirmed", row.last_confirmed],
      ["thread_id", row.thread_id],
      ["support_count", row.support_count],
      ["links", links],
    ],
    row.content,
  );
}

function coreLinks(db: BrainDb, coreId: string): string[] {
  return (
    db.prepare("SELECT kind, target FROM core_link WHERE core_id = ? ORDER BY kind, target").all(coreId) as Array<{
      kind: string;
      target: string;
    }>
  ).map((link) => `${link.kind}:${link.target}`);
}

export function addCoreEntry(db: BrainDb, input: CoreInput, vault?: Vault | null): { id: string; created: boolean } {
  const content = input.content.trim();
  if (!content) throw new Error("content is required");
  const section = input.section.trim();
  if (!section) throw new Error("section is required");
  const id = shortId("core", section, normalizeClaim(content), input.label ?? "");
  const now = Date.now();
  const existing = db.prepare("SELECT * FROM core_entry WHERE id = ?").get(id) as CoreRow | undefined;
  const row: CoreRow = existing ?? {
    id,
    section,
    label: input.label ?? null,
    content,
    origin: input.origin ?? "stated",
    polarity: input.polarity ?? "positive",
    confidence: input.confidence ?? 1,
    status: input.status ?? "active",
    superseded_by: null,
    pinned: input.pinned ? 1 : 0,
    first_seen: now,
    last_confirmed: now,
    thread_id: input.threadId ?? null,
    support_count: input.supportCount ?? null,
  };
  if (vault) writeCoreVault(vault, row, existing ? coreLinks(db, id) : []);
  if (!existing) {
    db.prepare(
      `INSERT INTO core_entry (
         id, section, label, content, origin, polarity, confidence, status,
         pinned, first_seen, last_confirmed, thread_id, support_count
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.section,
      row.label,
      row.content,
      row.origin,
      row.polarity,
      row.confidence,
      row.status,
      row.pinned,
      row.first_seen,
      row.last_confirmed,
      row.thread_id,
      row.support_count,
    );
  }
  return { id, created: !existing };
}

export function listCoreEntries(
  db: BrainDb,
  options: { section?: string; status?: string; limit?: number } = {},
): CoreRow[] {
  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (options.section) {
    conditions.push("section = ?");
    params.push(options.section);
  }
  conditions.push("status = ?");
  params.push(options.status ?? "active");
  params.push(options.limit ?? 100);
  return db
    .prepare(`SELECT * FROM core_entry WHERE ${conditions.join(" AND ")} ORDER BY section, pinned DESC, content LIMIT ?`)
    .all(...params) as CoreRow[];
}

export function addCoreLink(
  db: BrainDb,
  coreId: string,
  kind: string,
  target: string,
  asOf = Date.now(),
  vault?: Vault | null,
): void {
  const existing = db.prepare("SELECT * FROM core_entry WHERE id = ?").get(coreId) as CoreRow | undefined;
  if (!existing) throw new Error(`unknown core entry: ${coreId}`);
  const links = [...new Set([...coreLinks(db, coreId), `${kind}:${target}`])];
  if (vault) writeCoreVault(vault, existing, links);
  db.prepare(
    `INSERT OR IGNORE INTO core_link (core_id, kind, target, as_of) VALUES (?, ?, ?, ?)`,
  ).run(coreId, kind, target, asOf);
}

export function findCoreEntry(db: BrainDb, ref: string): CoreRow | null {
  const exact = db.prepare("SELECT * FROM core_entry WHERE id = ?").get(ref) as CoreRow | undefined;
  if (exact) return exact;
  const matches = db
    .prepare("SELECT id FROM core_entry WHERE id LIKE ? ORDER BY last_confirmed DESC LIMIT 2")
    .all(`${ref}%`) as Array<{ id: string }>;
  if (matches.length !== 1) return null;
  return db.prepare("SELECT * FROM core_entry WHERE id = ?").get(matches[0].id) as CoreRow;
}

export function setCoreStatus(
  db: BrainDb,
  ref: string,
  status: string,
  vault?: Vault | null,
  supersededBy: string | null = null,
): CoreRow {
  const entry = findCoreEntry(db, ref);
  if (!entry) throw new Error(`unknown core entry: ${ref}`);
  if (supersededBy) {
    const target = findCoreEntry(db, supersededBy);
    if (!target) throw new Error(`unknown superseding core entry: ${supersededBy}`);
    if (target.id === entry.id) throw new Error("a core entry cannot supersede itself");
  }
  const updated: CoreRow = { ...entry, status, superseded_by: supersededBy };
  if (vault) writeCoreVault(vault, updated, coreLinks(db, entry.id));
  db.prepare("UPDATE core_entry SET status = ?, superseded_by = ? WHERE id = ?").run(
    status,
    supersededBy,
    entry.id,
  );
  return updated;
}
