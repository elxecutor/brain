import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import { addEngram } from "./memory.js";
import type { Vault } from "./vault.js";

export interface RuleHit {
  claim: string;
  kind: string;
  predicate: string;
  objectText: string;
  confidence: number;
  polarity: "positive" | "negative";
}

export interface ExtractOptions {
  limit?: number;
  traceId?: string;
  threadId?: string | null;
  dryRun?: boolean;
  force?: boolean;
}

export interface ExtractReport {
  runId: string | null;
  traces: number;
  claims: number;
  created: number;
  linked: number;
  errors: number;
  dryRun: boolean;
  samples: Array<{ traceId: string; claim: string }>;
}

const PRONOUN_OBJECT =
  /^(it|this|that|these|those|they|them|he|she|him|her|there|here|one|something|anything|nothing|stuff|things)\b/i;

function cleanObject(raw: string): string | null {
  let text = raw.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  text = text.split(/\s+(?:because|but|so|since|although|though|which|while|and then)\s+/i)[0].trim();
  text = text.replace(/[,;:]+$/g, "").trim();
  text = text.replace(/\s+/g, " ");
  if (text.length < 2 || text.length > 120) return null;
  if (PRONOUN_OBJECT.test(text)) return null;
  if (/[.!?]$/.test(text)) return null;
  return text;
}

function push(
  hits: RuleHit[],
  seen: Set<string>,
  hit: Omit<RuleHit, "claim"> & { claim: string },
): void {
  const claim = hit.claim.replace(/\s+/g, " ").trim();
  if (seen.has(claim)) return;
  seen.add(claim);
  hits.push({ ...hit, claim });
}

export function ruleHits(text: string): RuleHit[] {
  const hits: RuleHit[] = [];
  const seen = new Set<string>();
  for (const sentence of text.split(/[.!?\n]+/)) {
    if (sentence.trim().length > 0) sentenceHits(sentence, hits, seen);
  }
  return hits;
}

function sentenceHits(text: string, hits: RuleHit[], seen: Set<string>): void {
  const name = text.match(
    /\b(?:[Mm]y name is|[Mm]y name's|[Cc]all me)\s+([\p{Lu}][\p{L}'-]+(?:\s+[\p{Lu}][\p{L}'-]+){0,3})/u,
  );
  if (name) {
    const object = cleanObject(name[1]);
    if (object) {
      push(hits, seen, {
        claim: `User's name is ${object}`,
        kind: "fact",
        predicate: "name",
        objectText: object,
        confidence: 0.95,
        polarity: "positive",
      });
    }
  }

  const work = text.match(/\bi (?:work|worked) (?:at|for)\s+([^.!?\n]{2,120})/i);
  if (work) {
    const object = cleanObject(work[1]);
    if (object) {
      push(hits, seen, {
        claim: `User works at ${object}`,
        kind: "fact",
        predicate: "worked_at",
        objectText: object,
        confidence: 0.9,
        polarity: "positive",
      });
    }
  }

  const study = text.match(/\bi (?:study|studied) (?:at|in)\s+([^.!?\n]{2,120})/i);
  if (study) {
    const object = cleanObject(study[1]);
    if (object) {
      push(hits, seen, {
        claim: `User studies at ${object}`,
        kind: "fact",
        predicate: "studied_at",
        objectText: object,
        confidence: 0.9,
        polarity: "positive",
      });
    }
  }

  const live = text.match(/\bi (?:live|lived|am living) in\s+([^.!?\n]{2,80})/i);
  if (live) {
    const object = cleanObject(live[1]);
    if (object) {
      push(hits, seen, {
        claim: `User lives in ${object}`,
        kind: "fact",
        predicate: "lives_in",
        objectText: object,
        confidence: 0.9,
        polarity: "positive",
      });
    }
  }

  const based = text.match(/\bi(?:'m| am) based in\s+([^.!?\n]{2,80})/i);
  if (based) {
    const object = cleanObject(based[1]);
    if (object) {
      push(hits, seen, {
        claim: `User is based in ${object}`,
        kind: "fact",
        predicate: "based_in",
        objectText: object,
        confidence: 0.9,
        polarity: "positive",
      });
    }
  }

  const from = text.match(/\bi(?:'m| am) from\s+([^.!?\n]{2,80})/i);
  if (from) {
    const object = cleanObject(from[1]);
    if (object) {
      push(hits, seen, {
        claim: `User is from ${object}`,
        kind: "fact",
        predicate: "from",
        objectText: object,
        confidence: 0.85,
        polarity: "positive",
      });
    }
  }

  const negativeLike = text.match(
    /\bi (?:do not|don't|dont) (?:really )?(?:like|love|enjoy)\s+([^.!?\n]{2,120})/i,
  );
  if (negativeLike) {
    const object = cleanObject(negativeLike[1]);
    if (object) {
      push(hits, seen, {
        claim: `User dislikes ${object}`,
        kind: "preference",
        predicate: "dislikes",
        objectText: object,
        confidence: 0.8,
        polarity: "negative",
      });
    }
  }

  const negative = text.match(/\bi (hate|dislike|avoid)\s+([^.!?\n]{2,120})/i);
  if (negative) {
    const object = cleanObject(negative[2]);
    if (object) {
      const verb = negative[1].toLowerCase();
      push(hits, seen, {
        claim: `User ${verb === "hate" ? "hates" : verb === "avoid" ? "avoids" : "dislikes"} ${object}`,
        kind: "preference",
        predicate: verb === "hate" ? "hates" : verb === "avoid" ? "avoids" : "dislikes",
        objectText: object,
        confidence: 0.8,
        polarity: "negative",
      });
    }
  }

  if (!negativeLike && !negative) {
    const positive = text.match(/\bi (prefer|like|love|enjoy)\s+([^.!?\n]{2,120})/i);
    if (positive) {
      const object = cleanObject(positive[2]);
      if (object) {
        const verb = positive[1].toLowerCase();
        const third = verb === "prefer" ? "prefers" : verb === "enjoy" ? "enjoys" : `${verb}s`;
        push(hits, seen, {
          claim: `User ${third} ${object}`,
          kind: "preference",
          predicate: third,
          objectText: object,
          confidence: 0.8,
          polarity: "positive",
        });
      }
    }
  }

  const use = text.match(/\bi (?:use|used|am using)\s+([^.!?\n]{2,80})/i);
  if (use) {
    const object = cleanObject(use[1]);
    if (object) {
      push(hits, seen, {
        claim: `User uses ${object}`,
        kind: "fact",
        predicate: "uses",
        objectText: object,
        confidence: 0.75,
        polarity: "positive",
      });
    }
  }

  const commitment = text.match(/\bi (?:will|plan to|need to|have to|am going to)\s+([^.!?\n]{2,120})/i);
  if (commitment) {
    const object = cleanObject(commitment[1]);
    if (object) {
      push(hits, seen, {
        claim: `User plans to ${object}`,
        kind: "commitment",
        predicate: "plans",
        objectText: object,
        confidence: 0.7,
        polarity: "positive",
      });
    }
  }
}

interface TraceRow {
  id: string;
  user_text: string | null;
  started_at: number;
}

function selectTraces(db: BrainDb, options: ExtractOptions): TraceRow[] {
  if (options.traceId) {
    return db
      .prepare("SELECT id, user_text, started_at FROM trace WHERE id = ?")
      .all(options.traceId) as TraceRow[];
  }
  const statuses = options.force ? ["pending", "rule"] : ["pending"];
  const placeholders = statuses.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT id, user_text, started_at FROM trace
        WHERE kind = 'conversation' AND extraction IN (${placeholders})
          AND user_text IS NOT NULL AND length(trim(user_text)) > 0
        ORDER BY started_at
        LIMIT ?`,
    )
    .all(...statuses, options.limit ?? 50) as TraceRow[];
}

export function extractRules(db: BrainDb, vault: Vault | null, options: ExtractOptions = {}): ExtractReport {
  const traces = selectTraces(db, options);
  const dryRun = options.dryRun ?? false;
  const report: ExtractReport = {
    runId: null,
    traces: traces.length,
    claims: 0,
    created: 0,
    linked: 0,
    errors: 0,
    dryRun,
    samples: [],
  };
  if (dryRun || traces.length === 0) {
    for (const trace of traces) {
      const hits = ruleHits(trace.user_text ?? "");
      report.claims += hits.length;
      for (const hit of hits.slice(0, 3)) {
        if (report.samples.length < 20) report.samples.push({ traceId: trace.id, claim: hit.claim });
      }
    }
    return report;
  }

  const runId = shortId("ext", "rules-1", String(Date.now()), String(traces.length));
  report.runId = runId;
  const now = Date.now();
  db.prepare(
    `INSERT INTO extraction_run (id, started_at, model, prompt_version, traces_in, engrams_out, questions_out, errors)
     VALUES (?, ?, 'rules', 'rules-1', ?, 0, 0, 0)`,
  ).run(runId, now, traces.length);

  for (const trace of traces) {
    try {
      const hits = ruleHits(trace.user_text ?? "");
      report.claims += hits.length;
      for (const hit of hits) {
        if (report.samples.length < 20) report.samples.push({ traceId: trace.id, claim: hit.claim });
        const result = addEngram(
          db,
          {
            claim: hit.claim,
            kind: hit.kind,
            predicate: hit.predicate,
            objectText: hit.objectText,
            confidence: hit.confidence,
            origin: "rule",
            polarity: hit.polarity,
            threadId: options.threadId ?? null,
            evidence: [trace.id],
            extractionRunId: runId,
          },
          vault,
        );
        if (result.created) report.created += 1;
        else report.linked += 1;
      }
      db.prepare("UPDATE trace SET extraction = 'rule' WHERE id = ?").run(trace.id);
    } catch {
      report.errors += 1;
    }
  }

  db.prepare(
    `UPDATE extraction_run SET finished_at = ?, engrams_out = ?, errors = ? WHERE id = ?`,
  ).run(Date.now(), report.created + report.linked, report.errors, runId);

  return report;
}
