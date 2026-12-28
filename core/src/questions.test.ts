import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { openBrain } from "./db.js";
import { findEngram } from "./memory.js";
import { answerQuestion, dismissQuestion, findQuestion, listQuestions, resolveQuestion } from "./questions.js";
import { reindexFromVault, vaultDrift } from "./reindex.js";
import { addEngram } from "./memory.js";
import { upsertTrace } from "./trace.js";
import { initVault, openVault } from "./vault.js";

function question(db: ReturnType<typeof openBrain>, id: string, status = "open", askedAt = 1): void {
  db.prepare(
    `INSERT INTO question (id, type, priority, question, status, asked_at, dedupe_key)
     VALUES (?, 'ambiguity', 2, ?, ?, ?, ?)`,
  ).run(id, `question ${id}`, status, askedAt, `key-${id}`);
}

test("list and answer questions", () => {
  const home = mkdtempSync("/tmp/opencode/brain-question-");
  try {
    const db = openBrain(home);
    question(db, "q_aaaaaaaaaaaa", "open", 2);
    question(db, "q_bbbbbbbbbbbb", "open", 1);
    question(db, "q_cccccccccccc", "answered", 3);

    expect(listQuestions(db).map((row) => row.id)).toEqual(["q_aaaaaaaaaaaa", "q_bbbbbbbbbbbb"]);
    expect(listQuestions(db, { status: "all" })).toHaveLength(3);

    expect(findQuestion(db, "q_aaaaaaaaaaaa")?.id).toBe("q_aaaaaaaaaaaa");
    expect(findQuestion(db, "q_aaa")?.id).toBe("q_aaaaaaaaaaaa");
    expect(findQuestion(db, "q_zzz")).toBeNull();

    const answered = answerQuestion(db, "q_aaa", "  the first one  ");
    expect(answered.status).toBe("answered");
    expect(answered.answer).toBe("the first one");
    expect(listQuestions(db).map((row) => row.id)).toEqual(["q_bbbbbbbbbbbb"]);

    expect(() => answerQuestion(db, "q_aaa", "again")).toThrow("already answered");
    expect(() => answerQuestion(db, "q_zzz", "x")).toThrow("unknown question");
    expect(() => answerQuestion(db, "q_bbb", "   ")).toThrow("answer is required");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("promoting an answer resolves a contradiction and supersedes the loser", () => {
  const home = mkdtempSync("/tmp/opencode/brain-question-resolve-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    db.prepare("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test')").run();
    const traceId = upsertTrace(db, {
      sourceId: "src",
      sessionId: "s",
      externalId: "t1",
      userText: "I live in Lagos",
      startedAt: 1,
      kind: "conversation",
    });
    const left = addEngram(
      db,
      { claim: "User lives in Lagos", kind: "fact", predicate: "lives_in", objectText: "Lagos", confidence: 0.9, evidence: [traceId] },
      vault,
    );
    const right = addEngram(
      db,
      {
        claim: "User lives in Abuja",
        kind: "fact",
        predicate: "lives_in",
        objectText: "Abuja",
        confidence: 0.8,
        status: "disputed",
        evidence: [traceId],
      },
      vault,
    );
    db.prepare(
      `INSERT INTO question (id, type, priority, question, target_kind, target_left, target_right, evidence, status, asked_at, dedupe_key)
       VALUES ('q_resolve0001', 'contradiction', 2, 'Lagos or Abuja?', 'engram', ?, ?, ?, 'open', 1, 'contradiction:lives_in:abuja')`,
    ).run(left.id, right.id, JSON.stringify([traceId]));

    const result = resolveQuestion(db, vault, "q_resolve0001", "Lagos");
    expect(result.question.status).toBe("answered");
    expect(result.resolution?.winner).toBe(left.id);
    expect(result.resolution?.superseded).toEqual([right.id]);
    expect(findEngram(db, left.id)?.status).toBe("active");
    expect(findEngram(db, right.id)?.status).toBe("superseded");
    expect(findEngram(db, right.id)?.superseded_by).toBe(left.id);
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a third answer becomes a new evidence-backed engram that retires both sides", () => {
  const home = mkdtempSync("/tmp/opencode/brain-question-third-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    db.prepare("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test')").run();
    const traceId = upsertTrace(db, {
      sourceId: "src",
      sessionId: "s",
      externalId: "t1",
      userText: "I live in Lagos",
      startedAt: 1,
      kind: "conversation",
    });
    const left = addEngram(
      db,
      { claim: "User lives in Lagos", kind: "fact", predicate: "lives_in", objectText: "Lagos", confidence: 0.9, evidence: [traceId] },
      vault,
    );
    const right = addEngram(
      db,
      {
        claim: "User lives in Abuja",
        kind: "fact",
        predicate: "lives_in",
        objectText: "Abuja",
        confidence: 0.8,
        status: "disputed",
        evidence: [traceId],
      },
      vault,
    );
    db.prepare(
      `INSERT INTO question (id, type, priority, question, target_kind, target_left, target_right, evidence, status, asked_at, dedupe_key)
       VALUES ('q_resolve0002', 'contradiction', 2, 'Lagos or Abuja?', 'engram', ?, ?, ?, 'open', 1, 'contradiction:lives_in:abuja')`,
    ).run(left.id, right.id, JSON.stringify([traceId]));

    const result = resolveQuestion(db, vault, "q_resolve0002", "Ibadan");
    expect(result.resolution?.created).toBeTruthy();
    const created = findEngram(db, result.resolution!.created!);
    expect(created?.claim).toBe("User lives in Ibadan");
    expect(created?.object_text).toBe("Ibadan");
    expect(created?.status).toBe("active");
    expect(created?.evidence).toEqual([traceId]);
    expect(findEngram(db, left.id)?.status).toBe("superseded");
    expect(findEngram(db, right.id)?.status).toBe("superseded");
    expect(findEngram(db, left.id)?.superseded_by).toBe(created?.id);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const rebuilt = reindexFromVault(db, vault);
    expect(rebuilt.engrams).toBe(3);
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("dismissed questions leave the open queue", () => {
  const home = mkdtempSync("/tmp/opencode/brain-question-dismiss-");
  try {
    const db = openBrain(home);
    question(db, "q_dismiss0001", "open", 1);
    const row = dismissQuestion(db, "q_dismiss", "not useful");
    expect(row.status).toBe("dismissed");
    expect(listQuestions(db)).toHaveLength(0);
    expect(() => dismissQuestion(db, "q_dismiss0001", "again")).toThrow("already dismissed");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
