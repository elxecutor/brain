import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import { addEngram, normalizeClaim } from "./memory.js";
import type { Vault } from "./vault.js";

export interface LlmExtractOptions {
  limit?: number;
  batchSize?: number;
  traceId?: string;
  threadId?: string | null;
  dryRun?: boolean;
  force?: boolean;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface LlmFact {
  claim: string;
  kind: string;
  subject: string | null;
  predicate: string | null;
  object: string | null;
  event_at: string | null;
  confidence: number;
  trace_id: string;
}

export interface LlmQuestion {
  type: string;
  question: string;
  options?: string[];
}

export interface LlmExtractReport {
  runId: string | null;
  model: string | null;
  traces: number;
  batches: number;
  facts: number;
  created: number;
  linked: number;
  disputed: number;
  questions: number;
  errors: number;
  dryRun: boolean;
  samples: Array<{ traceId: string; claim: string }>;
}

const DEFAULT_MODEL = "deepseek-v4.1-flash:free";
const FALLBACK_MODELS = ["deepseek-v4.1-flash:free", "deepseek-v4-flash:free", "mimo-v2.5:free"];
const PROMPT_VERSION = "llm-1";
const ALLOWED_KINDS = new Set([
  "fact",
  "event",
  "preference",
  "commitment",
  "plan",
  "obstacle",
  "task",
  "achievement",
  "relationship",
]);
const FUNCTIONAL_PREDICATES = new Set([
  "name",
  "full_name",
  "lives_in",
  "based_in",
  "from",
  "birthday",
  "age",
]);
const PREDICATE_ALIASES: Record<string, string> = {
  name_is: "name",
  is_named: "name",
  named: "name",
  full_name_is: "full_name",
  fullname: "full_name",
  first_name_is: "first_name",
  last_name_is: "last_name",
};
const PRONOUN =
  /\b(he|she|it|they|them|his|her|hers|their|theirs|this|that|these|those|here|there)\b/i;

interface TraceRow {
  id: string;
  user_text: string | null;
  assistant_text: string | null;
  started_at: number;
}

function normalizePredicate(raw: string): string | null {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  if (!base) return null;
  return PREDICATE_ALIASES[base] ?? base;
}

function clipText(text: string | null, max: number): string {
  if (!text) return "";
  const flat = text.replace(/\r\n/g, "\n").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}\n…[truncated]`;
}

function selectTraces(db: BrainDb, options: LlmExtractOptions): TraceRow[] {
  if (options.traceId) {
    return db
      .prepare("SELECT id, user_text, assistant_text, started_at FROM trace WHERE id = ?")
      .all(options.traceId) as TraceRow[];
  }
  const statuses = options.force ? ["pending", "rule", "llm", "failed"] : ["pending"];
  const placeholders = statuses.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT id, user_text, assistant_text, started_at FROM trace
        WHERE kind = 'conversation' AND extraction IN (${placeholders})
          AND user_text IS NOT NULL AND length(trim(user_text)) > 0
        ORDER BY started_at
        LIMIT ?`,
    )
    .all(...statuses, options.limit ?? 40) as TraceRow[];
}

function knownContext(db: BrainDb): string {
  const core = db
    .prepare(
      "SELECT label, content FROM core_entry WHERE section = 'identity' AND status = 'active' ORDER BY pinned DESC, last_confirmed DESC LIMIT 6",
    )
    .all() as Array<{ label: string | null; content: string }>;
  if (core.length === 0) return "No confirmed identity details are known; use \"User\" as the subject.";
  return `Known identity details:\n${core
    .map((entry) => `- ${entry.label ? `${entry.label}: ` : ""}${entry.content}`)
    .join("\n")}`;
}

function systemPrompt(db: BrainDb): string {
  return `You extract durable memory about one user from conversation turns.
Return JSON only, with this shape:
{"facts":[{"claim":"self-contained sentence about the user","kind":"fact|event|preference|commitment|plan|obstacle|task|achievement|relationship","subject":"name or User","predicate":"short_snake_case","object":"literal or null","event_at":"ISO date or null","confidence":0.0,"trace_id":"trc_..."}],"questions":[{"type":"ambiguity|contradiction|missing","question":"...","options":[]}]}

Rules:
- Extract durable memory, not a transcript summary. Prefer facts about the user, their projects, tools, constraints, preferences, relationships, plans, commitments, achievements, and obstacles.
- Skip greetings, acknowledgements ("proceed", "ok"), transient debugging steps, one-off implementation instructions, and anything that only matters for the current task.
- Only extract what the user stated or clearly committed to. Never attribute the assistant's words to the user.
- Every claim must be self-contained: no pronouns or deictics (he, she, it, they, this, that, these, those, here, there). Use the user's name or "User" as the subject.
- If a reference cannot be resolved inside the same turn, skip the fact.
- Include only facts with confidence >= 0.6.
- trace_id must be one of the provided ids.
- Do not invent facts, dates, or objects.
- Ask a question instead of guessing when a fact is ambiguous.
${knownContext(db)}`;
}

function batchPrompt(traces: TraceRow[]): string {
  return traces
    .map((trace, index) => {
      const at = new Date(trace.started_at).toISOString();
      return `[${index + 1}] trace_id=${trace.id} at=${at}
USER: ${clipText(trace.user_text, 1800)}
ASSISTANT: ${clipText(trace.assistant_text, 1200)}`;
    })
    .join("\n\n");
}

function parseJson(content: string): unknown {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model response has no JSON object");
  return JSON.parse(trimmed.slice(start, end + 1));
}

function cleanClaim(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const claim = value.replace(/\s+/g, " ").trim();
  if (claim.length < 4 || claim.length > 400) return null;
  if (PRONOUN.test(claim)) return null;
  return claim;
}

function validateFacts(value: unknown, traceIds: Set<string>): LlmFact[] {
  if (!value || typeof value !== "object") return [];
  const raw = (value as { facts?: unknown }).facts;
  if (!Array.isArray(raw)) return [];
  const facts: LlmFact[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const claim = cleanClaim(row.claim);
    if (!claim) continue;
    const traceId = typeof row.trace_id === "string" ? row.trace_id : "";
    if (!traceIds.has(traceId)) continue;
    const kind = typeof row.kind === "string" ? row.kind : "fact";
    if (!ALLOWED_KINDS.has(kind)) continue;
    const confidence = typeof row.confidence === "number" ? row.confidence : Number(row.confidence);
    if (!Number.isFinite(confidence) || confidence < 0.6) continue;
    const subject = typeof row.subject === "string" ? row.subject.trim() : null;
    const subjectText = subject && subject.length > 0 ? subject : "User";
    if (!claim.toLowerCase().includes(subjectText.toLowerCase()) && subjectText !== "User") continue;
    if (!claim.toLowerCase().includes("user") && subjectText === "User") continue;
    const key = normalizeClaim(claim);
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push({
      claim,
      kind,
      subject: subjectText,
      predicate: typeof row.predicate === "string" ? normalizePredicate(row.predicate) : null,
      object: typeof row.object === "string" ? row.object.trim().slice(0, 400) : null,
      event_at: typeof row.event_at === "string" ? row.event_at : null,
      confidence: Math.min(1, Math.max(0, confidence)),
      trace_id: traceId,
    });
  }
  return facts;
}

function validateQuestions(value: unknown): LlmQuestion[] {
  if (!value || typeof value !== "object") return [];
  const raw = (value as { questions?: unknown }).questions;
  if (!Array.isArray(raw)) return [];
  const questions: LlmQuestion[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const question = typeof row.question === "string" ? row.question.trim() : "";
    if (question.length < 8 || question.length > 400) continue;
    questions.push({
      type: typeof row.type === "string" ? row.type : "ambiguity",
      question,
      options: Array.isArray(row.options) ? row.options.filter((value): value is string => typeof value === "string") : [],
    });
    if (questions.length >= 5) break;
  }
  return questions;
}

function dateValue(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

interface ChatResult {
  content: string;
  model: string;
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number;
}

async function chat(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: string; content: string }>,
  maxTokens = 4096,
): Promise<ChatResult> {
  const started = Date.now();
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, temperature: 0, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`model ${model} failed (${response.status}): ${text.slice(0, 300)}`);
  }
  const body = JSON.parse(text) as {
    model?: string;
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new Error(`model ${model} returned no content`);
  }
  const finishReason = body.choices?.[0]?.finish_reason ?? null;
  if (finishReason === "length") {
    throw new Error(`model ${model} hit the token cap`);
  }
  return {
    content,
    model: body.model ?? model,
    tokensIn: body.usage?.prompt_tokens ?? null,
    tokensOut: body.usage?.completion_tokens ?? null,
    latencyMs: Date.now() - started,
  };
}

async function chatWithFallback(
  baseUrl: string,
  apiKey: string,
  primary: string,
  messages: Array<{ role: string; content: string }>,
): Promise<ChatResult> {
  const models = [primary, ...FALLBACK_MODELS.filter((model) => model !== primary)];
  let lastError: unknown = null;
  for (const model of models) {
    try {
      return await chat(baseUrl, apiKey, model, messages);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("token cap")) {
        try {
          return await chat(baseUrl, apiKey, model, messages, 8192);
        } catch (retryError) {
          lastError = retryError;
          continue;
        }
      }
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function recordCall(
  db: BrainDb,
  model: string,
  status: string,
  tokensIn: number | null,
  tokensOut: number | null,
  latencyMs: number,
  error?: string,
): void {
  db.prepare(
    `INSERT INTO model_call (purpose, model, status, tokens_in, tokens_out, latency_ms, error, created_at)
     VALUES ('extract', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(model, status, tokensIn, tokensOut, latencyMs, error ?? null, Date.now());
}

function questionKey(predicate: string, object: string): string {
  return `contradiction:${predicate}:${normalizeClaim(object)}`;
}

function contradiction(
  db: BrainDb,
  fact: LlmFact,
): { existingId: string; existingObject: string } | null {
  if (!fact.predicate || !fact.object || !FUNCTIONAL_PREDICATES.has(fact.predicate)) return null;
  const row = db
    .prepare(
      `SELECT id, object_text FROM engram
        WHERE status = 'active' AND predicate = ? AND object_text IS NOT NULL
          AND lower(object_text) != lower(?)
        ORDER BY created_at LIMIT 1`,
    )
    .get(fact.predicate, fact.object) as { id: string; object_text: string } | undefined;
  return row ? { existingId: row.id, existingObject: row.object_text } : null;
}

function insertQuestion(
  db: BrainDb,
  question: LlmQuestion,
  traceIds: string[],
  target?: { left: string; right: string; predicate: string; object: string },
): boolean {
  const key = target
    ? questionKey(target.predicate, target.object)
    : `extract:${normalizeClaim(question.question)}`;
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO question (
         id, type, priority, question, options, target_kind, target_left, target_right,
         evidence, status, asked_at, dedupe_key
       ) VALUES (?, ?, 2, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    )
    .run(
      shortId("q", key),
      question.type,
      question.question,
      question.options && question.options.length > 0 ? JSON.stringify(question.options) : null,
      target ? "engram" : null,
      target?.left ?? null,
      target?.right ?? null,
      JSON.stringify(traceIds),
      Date.now(),
      key,
    );
  return result.changes > 0;
}

export async function extractLlm(
  db: BrainDb,
  vault: Vault | null,
  options: LlmExtractOptions = {},
): Promise<LlmExtractReport> {
  const traces = selectTraces(db, options);
  const dryRun = options.dryRun ?? false;
  const batchSize = Math.max(1, Math.min(20, options.batchSize ?? 8));
  const report: LlmExtractReport = {
    runId: null,
    model: null,
    traces: traces.length,
    batches: 0,
    facts: 0,
    created: 0,
    linked: 0,
    disputed: 0,
    questions: 0,
    errors: 0,
    dryRun,
    samples: [],
  };
  if (traces.length === 0) return report;

  const baseUrl = options.baseUrl ?? process.env.BRAIN_EXTRACT_BASE_URL ?? process.env.OPENAI_BASE_URL;
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
  if (!baseUrl || !apiKey) {
    throw new Error("LLM extraction needs OPENAI_BASE_URL and OPENAI_API_KEY (or BRAIN_EXTRACT_*)");
  }
  const primary = options.model ?? process.env.BRAIN_EXTRACT_MODEL ?? DEFAULT_MODEL;

  const runId = dryRun ? null : shortId("ext", "llm-1", String(Date.now()), String(traces.length));
  if (runId) {
    db.prepare(
      "UPDATE extraction_run SET finished_at = ?, error_detail = COALESCE(error_detail, 'interrupted') WHERE finished_at IS NULL AND started_at < ?",
    ).run(Date.now(), Date.now() - 10 * 60 * 1000);
    db.prepare(
      `INSERT INTO extraction_run (id, started_at, model, prompt_version, traces_in, engrams_out, questions_out, errors)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0)`,
    ).run(runId, Date.now(), primary, PROMPT_VERSION, traces.length);
  }
  report.runId = runId;

  const system = systemPrompt(db);
  let usedModel: string | null = null;

  const markTrace = (id: string, status: string): void => {
    if (!dryRun) db.prepare("UPDATE trace SET extraction = ? WHERE id = ?").run(status, id);
  };

  const isParseError = (error: unknown): boolean => {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("JSON") || message.includes("no JSON");
  };

  const runBatch = async (batch: TraceRow[]): Promise<void> => {
    const traceIds = new Set(batch.map((trace) => trace.id));
    const messages = [
      { role: "system", content: system },
      { role: "user", content: batchPrompt(batch) },
    ];
    report.batches += 1;
    const result = await chatWithFallback(baseUrl, apiKey, primary, messages);
    usedModel = result.model;
    report.model = usedModel;
    if (!dryRun) {
      recordCall(db, result.model, "ok", result.tokensIn, result.tokensOut, result.latencyMs);
    }
    const parsed = parseJson(result.content);
    const facts = validateFacts(parsed, traceIds);
    const questions = validateQuestions(parsed);
    report.facts += facts.length;
    for (const fact of facts) {
      if (report.samples.length < 20) report.samples.push({ traceId: fact.trace_id, claim: fact.claim });
      if (dryRun) continue;
      const clash = contradiction(db, fact);
      const status = clash ? "disputed" : "active";
      const resultInsert = addEngram(
        db,
        {
          claim: fact.claim,
          kind: fact.kind,
          predicate: fact.predicate,
          objectText: fact.object,
          eventAt: dateValue(fact.event_at),
          confidence: fact.confidence,
          origin: "llm",
          status,
          threadId: options.threadId ?? null,
          evidence: [fact.trace_id],
          extractionRunId: runId,
        },
        vault,
      );
      if (resultInsert.created) report.created += 1;
      else report.linked += 1;
      if (clash && resultInsert.created) {
        report.disputed += 1;
        const inserted = insertQuestion(
          db,
          {
            type: "contradiction",
            question: `Which is right: "${clash.existingObject}" or "${fact.object}" for ${fact.predicate}?`,
            options: [clash.existingObject, fact.object ?? ""].filter(Boolean),
          },
          [fact.trace_id],
          {
            left: clash.existingId,
            right: resultInsert.id,
            predicate: fact.predicate ?? "",
            object: fact.object ?? "",
          },
        );
        if (inserted) report.questions += 1;
      }
    }
    for (const question of questions) {
      if (dryRun) continue;
      if (insertQuestion(db, question, batch.map((trace) => trace.id))) report.questions += 1;
    }
    for (const trace of batch) markTrace(trace.id, "llm");
  };

  for (let offset = 0; offset < traces.length; offset += batchSize) {
    const batch = traces.slice(offset, offset + batchSize);
    try {
      await runBatch(batch);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report.errors += 1;
      if (!dryRun) recordCall(db, primary, "error", null, null, 0, message);
      if (isParseError(error)) {
        if (batch.length > 1) {
          for (const trace of batch) {
            try {
              await runBatch([trace]);
            } catch (inner) {
              report.errors += 1;
              if (!dryRun) {
                recordCall(
                  db,
                  primary,
                  "error",
                  null,
                  null,
                  0,
                  inner instanceof Error ? inner.message : String(inner),
                );
                markTrace(trace.id, "failed");
              }
            }
          }
        } else {
          markTrace(batch[0].id, "failed");
        }
      }
    }
  }

  if (runId) {
    db.prepare(
      `UPDATE extraction_run SET finished_at = ?, model = ?, engrams_out = ?, questions_out = ?, errors = ? WHERE id = ?`,
    ).run(Date.now(), usedModel ?? primary, report.created + report.linked, report.questions, report.errors, runId);
  }

  return report;
}
