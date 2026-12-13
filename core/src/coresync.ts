import type { BrainDb } from "./db.js";
import { addCoreEntry, addCoreLink, normalizeClaim, type CoreRow } from "./memory.js";
import type { Vault } from "./vault.js";

export interface CoreProposal {
  section: string;
  label: string;
  content: string;
  confidence: number;
  engrams: string[];
}

export interface CoreSyncReport {
  engrams: number;
  proposals: CoreProposal[];
  created: string[];
  existing: string[];
  links: number;
  applied: boolean;
}

const NEGATION = /\b(not|no|never|cannot|can't|doesn't|don't|isn't|wasn't|aren't|won't)\b/i;

const RULES: Array<{ section: string; label: string; test: RegExp; kinds?: string[] }> = [
  {
    section: "identity",
    label: "name",
    test: /^(name|full_name|first_name|last_name|has_name)$/,
  },
  {
    section: "identity",
    label: "location",
    test: /^(lives_in|home_location|residence|based_in|location|city|country|current_location|home_city)$/,
  },
  {
    section: "identity",
    label: "study",
    test: /^(student_status|is_student|is_ee_student|studies|studies_at|studying|field_of_study|cgpa|has_cgpa)$|^studies_/,
  },
  {
    section: "identity",
    label: "work",
    test: /^(employment|employment_status|works_as|works_at|worked_at|job|role)$/,
  },
  {
    section: "identity",
    label: "github",
    test: /^github/,
  },
  {
    section: "identity",
    label: "contact",
    test: /^(email|personal_email|work_email|phone|phone_number|contact_email)$/,
  },
];

interface EngramRow {
  id: string;
  kind: string;
  claim: string;
  predicate: string | null;
  confidence: number;
  status: string;
}

function classify(predicate: string | null): { section: string; label: string } | null {
  if (!predicate) return null;
  for (const rule of RULES) if (rule.test.test(predicate)) return { section: rule.section, label: rule.label };
  return null;
}

export function proposeCore(db: BrainDb, options: { minConfidence?: number } = {}): CoreProposal[] {
  const minConfidence = options.minConfidence ?? 0.85;
  const rows = db
    .prepare(
      `SELECT id, kind, claim, predicate, confidence, status FROM engram
        WHERE status = 'active' AND predicate IS NOT NULL AND confidence >= ?
        ORDER BY confidence DESC, created_at ASC`,
    )
    .all(minConfidence) as EngramRow[];
  const groups = new Map<string, CoreProposal>();
  for (const row of rows) {
    if (row.kind === "task" || row.kind === "plan") continue;
    if (!/\buser\b/i.test(row.claim)) continue;
    if (NEGATION.test(row.claim)) continue;
    const target = classify(row.predicate);
    if (!target) continue;
    const key = `${target.section}|${target.label}|${normalizeClaim(row.claim)}`;
    const existing = groups.get(key);
    if (existing) {
      existing.engrams.push(row.id);
      existing.confidence = Math.max(existing.confidence, row.confidence);
    } else {
      groups.set(key, {
        section: target.section,
        label: target.label,
        content: row.claim,
        confidence: row.confidence,
        engrams: [row.id],
      });
    }
  }
  return [...groups.values()];
}

export function applyCoreProposals(db: BrainDb, vault: Vault | null, proposals: CoreProposal[]): CoreSyncReport {
  const report: CoreSyncReport = {
    engrams: proposals.reduce((sum, proposal) => sum + proposal.engrams.length, 0),
    proposals,
    created: [],
    existing: [],
    links: 0,
    applied: true,
  };
  for (const proposal of proposals) {
    const result = addCoreEntry(
      db,
      {
        section: proposal.section,
        content: proposal.content,
        label: proposal.label,
        origin: "consolidated",
        confidence: proposal.confidence,
        supportCount: proposal.engrams.length,
      },
      vault,
    );
    if (result.created) report.created.push(result.id);
    else report.existing.push(result.id);
    for (const engramId of proposal.engrams) {
      addCoreLink(db, result.id, "evidence", engramId, Date.now(), vault);
      report.links += 1;
    }
  }
  return report;
}

export function syncCore(
  db: BrainDb,
  vault: Vault | null,
  options: { apply?: boolean; minConfidence?: number } = {},
): CoreSyncReport {
  const proposals = proposeCore(db, { minConfidence: options.minConfidence });
  if (!options.apply) {
    return {
      engrams: proposals.reduce((sum, proposal) => sum + proposal.engrams.length, 0),
      proposals,
      created: [],
      existing: [],
      links: 0,
      applied: false,
    };
  }
  return applyCoreProposals(db, vault, proposals);
}

export function coreEntriesForEngram(db: BrainDb, engramId: string): CoreRow[] {
  return db
    .prepare(
      `SELECT c.* FROM core_entry c
         JOIN core_link l ON l.core_id = c.id
        WHERE l.kind = 'evidence' AND l.target = ? AND c.status = 'active'`,
    )
    .all(engramId) as CoreRow[];
}
