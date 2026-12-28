import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { openBrain } from "./db.js";
import { extractLlm } from "./extract-llm.js";
import { upsertTrace } from "./trace.js";

function turn(db: ReturnType<typeof openBrain>, externalId: string, userText: string, startedAt = 1): string {
  db.prepare("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test') ON CONFLICT(id) DO NOTHING").run();
  return upsertTrace(db, {
    sourceId: "src",
    sessionId: "s",
    externalId,
    userText,
    startedAt,
    kind: "conversation",
  });
}

function response(facts: unknown[], questions: unknown[] = []): string {
  return JSON.stringify({ facts, questions });
}

test("llm extraction applies the hard gates and records the run", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-llm-");
  let payload = "";
  const server = Bun.serve({
    port: 0,
    async fetch() {
      return new Response(
        JSON.stringify({
          model: "mock-model",
          choices: [{ message: { content: payload } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const db = openBrain(home);
    const traceId = turn(db, "t1", "I work at Acme. I like it. I live in Lagos.");
    payload = response([
      {
        claim: "User works at Acme",
        kind: "fact",
        subject: "User",
        predicate: "worked_at",
        object: "Acme",
        event_at: null,
        confidence: 0.9,
        trace_id: traceId,
      },
      {
        claim: "User likes it",
        kind: "preference",
        subject: "User",
        predicate: "likes",
        object: "it",
        event_at: null,
        confidence: 0.9,
        trace_id: traceId,
      },
      {
        claim: "User lives in Lagos",
        kind: "fact",
        subject: "User",
        predicate: "lives_in",
        object: "Lagos",
        event_at: null,
        confidence: 0.9,
        trace_id: "trc_missing",
      },
      {
        claim: "User is a builder",
        kind: "nonsense",
        subject: "User",
        predicate: "is",
        object: "builder",
        event_at: null,
        confidence: 0.9,
        trace_id: traceId,
      },
      {
        claim: "User is unsure",
        kind: "fact",
        subject: "User",
        predicate: "is",
        object: "unsure",
        event_at: null,
        confidence: 0.2,
        trace_id: traceId,
      },
    ]);

    const report = await extractLlm(db, null, {
      limit: 1,
      baseUrl: `http://localhost:${server.port}`,
      apiKey: "test",
      model: "mock",
    });
    expect(report.traces).toBe(1);
    expect(report.facts).toBe(1);
    expect(report.created).toBe(1);
    expect(report.errors).toBe(0);
    expect(report.model).toBe("mock-model");

    const engrams = db.prepare("SELECT * FROM engram").all() as Array<Record<string, unknown>>;
    expect(engrams).toHaveLength(1);
    expect(engrams[0].claim).toBe("User works at Acme");
    expect(engrams[0].origin).toBe("llm");
    expect(engrams[0].extraction_run_id).toBe(report.runId);
    expect(
      (db.prepare("SELECT extraction FROM trace WHERE id = ?").get(traceId) as { extraction: string }).extraction,
    ).toBe("llm");
    const run = db.prepare("SELECT * FROM extraction_run WHERE id = ?").get(report.runId) as Record<string, unknown>;
    expect(run.model).toBe("mock-model");
    expect(run.engrams_out).toBe(1);
    const calls = db.prepare("SELECT * FROM model_call").all() as Array<Record<string, unknown>>;
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe("ok");
    db.close();
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("llm extraction keeps contradictions disputed and asks a question", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-llm-contradiction-");
  let payload = "";
  const server = Bun.serve({
    port: 0,
    async fetch() {
      return new Response(
        JSON.stringify({ model: "mock-model", choices: [{ message: { content: payload } }] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const db = openBrain(home);
    const first = turn(db, "t1", "I live in Lagos.", 1);
    payload = response([
      {
        claim: "User lives in Lagos",
        kind: "fact",
        subject: "User",
        predicate: "lives_in",
        object: "Lagos",
        event_at: null,
        confidence: 0.9,
        trace_id: first,
      },
    ]);
    await extractLlm(db, null, { limit: 1, baseUrl: `http://localhost:${server.port}`, apiKey: "test", model: "mock" });

    const second = turn(db, "t2", "Actually I live in Abuja.", 2);
    payload = response([
      {
        claim: "User lives in Abuja",
        kind: "fact",
        subject: "User",
        predicate: "lives_in",
        object: "Abuja",
        event_at: null,
        confidence: 0.9,
        trace_id: second,
      },
    ]);
    const report = await extractLlm(db, null, {
      limit: 1,
      baseUrl: `http://localhost:${server.port}`,
      apiKey: "test",
      model: "mock",
    });
    expect(report.disputed).toBe(1);
    expect(report.questions).toBe(1);
    const status = db
      .prepare("SELECT status FROM engram WHERE claim = 'User lives in Abuja'")
      .get() as { status: string };
    expect(status.status).toBe("disputed");
    const question = db.prepare("SELECT * FROM question WHERE status = 'open'").get() as Record<string, unknown>;
    expect(String(question.question)).toContain("Lagos");
    expect(String(question.question)).toContain("Abuja");
    db.close();
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("predicate aliases normalise and full-name contradictions are disputed", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-llm-fullname-");
  let payload = "";
  const server = Bun.serve({
    port: 0,
    async fetch() {
      return new Response(
        JSON.stringify({ model: "mock-model", choices: [{ message: { content: payload } }] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const db = openBrain(home);
    const first = turn(db, "t1", "My full name is Imran Majekodunmi Ogungbayi.", 1);
    payload = response([
      {
        claim: "User's full name is Imran Majekodunmi Ogungbayi",
        kind: "fact",
        subject: "User",
        predicate: "full_name_is",
        object: "Imran Majekodunmi Ogungbayi",
        event_at: null,
        confidence: 0.9,
        trace_id: first,
      },
    ]);
    await extractLlm(db, null, { limit: 1, baseUrl: `http://localhost:${server.port}`, apiKey: "test", model: "mock" });

    const second = turn(db, "t2", "It is Ogungbayi Imran Majekodunmi.", 2);
    payload = response([
      {
        claim: "User's full name is Ogungbayi Imran Majekodunmi",
        kind: "fact",
        subject: "User",
        predicate: "full_name",
        object: "Ogungbayi Imran Majekodunmi",
        event_at: null,
        confidence: 0.9,
        trace_id: second,
      },
    ]);
    const report = await extractLlm(db, null, {
      limit: 1,
      baseUrl: `http://localhost:${server.port}`,
      apiKey: "test",
      model: "mock",
    });
    expect(report.disputed).toBe(1);
    expect(report.questions).toBe(1);
    const predicates = db
      .prepare("SELECT DISTINCT predicate FROM engram WHERE claim LIKE '%full name%' ORDER BY predicate")
      .all() as Array<{ predicate: string }>;
    expect(predicates.map((row) => row.predicate)).toEqual(["full_name"]);
    const question = db.prepare("SELECT * FROM question WHERE status = 'open'").get() as Record<string, unknown>;
    expect(String(question.question)).toContain("Ogungbayi Imran Majekodunmi");
    db.close();
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("llm dry run calls the model but writes nothing", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-llm-dry-");
  let calls = 0;
  let traceId = "";
  const server = Bun.serve({
    port: 0,
    async fetch() {
      calls += 1;
      return new Response(
        JSON.stringify({
          model: "mock-model",
          choices: [
            {
              message: {
                content: response([
                  {
                    claim: "User uses Bun",
                    kind: "fact",
                    subject: "User",
                    predicate: "uses",
                    object: "Bun",
                    event_at: null,
                    confidence: 0.9,
                    trace_id: traceId,
                  },
                ]),
              },
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const db = openBrain(home);
    traceId = turn(db, "t1", "I use Bun.");
    const report = await extractLlm(db, null, {
      limit: 1,
      dryRun: true,
      baseUrl: `http://localhost:${server.port}`,
      apiKey: "test",
      model: "mock",
    });
    expect(calls).toBe(1);
    expect(report.facts).toBe(1);
    expect(report.created).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM engram").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM model_call").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM extraction_run").get() as { n: number }).n).toBe(0);
    db.close();
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a malformed batch splits and isolates the poison trace", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-llm-poison-");
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { messages: Array<{ role: string; content: string }> };
      const prompt = body.messages[body.messages.length - 1]?.content ?? "";
      if (prompt.includes("POISON")) {
        return new Response(
          JSON.stringify({ model: "mock-model", choices: [{ message: { content: "{not json" } }] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      const traceId = prompt.match(/trace_id=(trc_[a-z0-9]+)/)?.[1] ?? "";
      return new Response(
        JSON.stringify({
          model: "mock-model",
          choices: [
            {
              message: {
                content: response([
                  {
                    claim: "User uses Bun",
                    kind: "fact",
                    subject: "User",
                    predicate: "uses",
                    object: "Bun",
                    event_at: null,
                    confidence: 0.9,
                    trace_id: traceId,
                  },
                ]),
              },
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const db = openBrain(home);
    const poison = turn(db, "t1", "POISON", 1);
    const good = turn(db, "t2", "I use Bun.", 2);
    const report = await extractLlm(db, null, {
      limit: 2,
      batchSize: 2,
      baseUrl: `http://localhost:${server.port}`,
      apiKey: "test",
      model: "mock",
    });
    expect(report.errors).toBeGreaterThan(0);
    expect(report.created).toBe(1);
    const statuses = db
      .prepare("SELECT id, extraction FROM trace ORDER BY started_at")
      .all() as Array<{ id: string; extraction: string }>;
    expect(statuses.find((row) => row.id === poison)?.extraction).toBe("failed");
    expect(statuses.find((row) => row.id === good)?.extraction).toBe("llm");
    expect((db.prepare("SELECT COUNT(*) AS n FROM engram").get() as { n: number }).n).toBe(1);
    db.close();
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
