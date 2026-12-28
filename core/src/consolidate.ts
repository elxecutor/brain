import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import { normalizeClaim, writeEngramVault, type EngramRow } from "./memory.js";
import type { Vault } from "./vault.js";

export interface ConsolidateOptions {
  dryRun?: boolean;
}

export interface MergeGroup {
  claim: string;
  canonical: string;
  merged: string[];
  evidence: number;
}

export interface ConsolidateReport {
  runId: string | null;
  engrams: number;
  groups: number;
  merged: number;
  retired: number;
  evidenceMoved: number;
  errors: number;
  dryRun: boolean;
  samples: MergeGroup[];
}

function evidenceOf(db: BrainDb, id: string): string[] {
  return (
    db.prepare("SELECT trace_id FROM engram_evidence WHERE engram_id = ? ORDER BY relation, trace_id").all(id) as Array<{
      trace_id: string;
    }>
  ).map((row) => row.trace_id);
}

function activeEngrams(db: BrainDb): EngramRow[] {
  return db
    .prepare("SELECT * FROM engram WHERE status = 'active' ORDER BY created_at, id")
    .all() as EngramRow[];
}

function canonicalOrder(a: EngramRow, b: EngramRow): number {
  if (b.confidence !== a.confidence) return b.confidence - a.confidence;
  if (a.created_at !== b.created_at) return a.created_at - b.created_at;
  return a.id.localeCompare(b.id);
}

export function consolidateDedupe(
  db: BrainDb,
  vault: Vault | null,
  options: ConsolidateOptions = {},
): ConsolidateReport {
  const dryRun = options.dryRun ?? false;
  const rows = activeEngrams(db);
  const groups = new Map<string, EngramRow[]>();
  for (const row of rows) {
    const key = normalizeClaim(row.claim);
    const bucket = groups.get(key);
    if (bucket) bucket.push(row);
    else groups.set(key, [row]);
  }

  const report: ConsolidateReport = {
    runId: null,
    engrams: rows.length,
    groups: 0,
    merged: 0,
    retired: 0,
    evidenceMoved: 0,
    errors: 0,
    dryRun,
    samples: [],
  };

  const work = [...groups.values()]
    .filter((bucket) => bucket.length > 1)
    .map((bucket) => {
      const sorted = [...bucket].sort(canonicalOrder);
      return { canonical: sorted[0], rest: sorted.slice(1), claim: sorted[0].claim };
    });
  report.groups = work.length;

  const runId = dryRun ? null : shortId("con", "dedupe", String(Date.now()), String(work.length));
  report.runId = runId;
  if (runId) {
    db.prepare(
      `INSERT INTO consolidation_run (id, started_at, engrams_in, proposals_out, applied_out, queued_out, retired_out, errors)
       VALUES (?, ?, ?, ?, 0, 0, 0, 0)`,
    ).run(runId, Date.now(), rows.length, work.length);
  }

  const update = db.prepare("UPDATE engram SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?");
  const move = db.prepare(
    `INSERT OR IGNORE INTO engram_evidence (engram_id, trace_id, relation, as_of)
     SELECT ?, trace_id, relation, as_of FROM engram_evidence WHERE engram_id = ?`,
  );

  for (const group of work) {
    if (report.samples.length < 20) {
      report.samples.push({
        claim: group.claim,
        canonical: group.canonical.id,
        merged: group.rest.map((row) => row.id),
        evidence: evidenceOf(db, group.canonical.id).length,
      });
    }
    if (dryRun) continue;
    try {
      const canonicalEvidence = new Set(evidenceOf(db, group.canonical.id));
      const mergedEvidence = new Set(canonicalEvidence);
      for (const row of group.rest) for (const traceId of evidenceOf(db, row.id)) mergedEvidence.add(traceId);

      const now = Date.now();
      if (vault) {
        writeEngramVault(vault, group.canonical, [...mergedEvidence].sort());
        for (const row of group.rest) {
          writeEngramVault(
            vault,
            { ...row, status: "superseded", superseded_by: group.canonical.id, updated_at: now },
            evidenceOf(db, row.id),
          );
        }
      }

      db.transaction(() => {
        for (const row of group.rest) {
          const before = evidenceOf(db, group.canonical.id).length;
          move.run(group.canonical.id, row.id);
          const after = evidenceOf(db, group.canonical.id).length;
          report.evidenceMoved += Math.max(0, after - before);
          update.run(group.canonical.id, now, row.id);
          report.retired += 1;
        }
      })();
      report.merged += 1;
    } catch {
      report.errors += 1;
    }
  }

  if (runId) {
    db.prepare(
      `UPDATE consolidation_run SET finished_at = ?, applied_out = ?, retired_out = ?, errors = ? WHERE id = ?`,
    ).run(Date.now(), report.merged, report.retired, report.errors, runId);
  }

  return report;
}
