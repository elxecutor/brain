import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import { addEngram, setEngramStatus } from "./memory.js";
import { reviewQueue } from "./review.js";
import { initVault } from "./vault.js";

test("reviewQueue is empty on a fresh brain", () => {
  const home = mkdtempSync("/tmp/opencode/brain-review-empty-");
  try {
    initVault(home);
    const db = openBrain(home);
    const report = reviewQueue(db);
    expect(report.counts).toEqual({ candidates: 0, questions: 0, disputes: 0, total: 0 });
    expect(report.candidates).toEqual([]);
    expect(report.questions).toEqual([]);
    expect(report.disputes).toEqual([]);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reviewQueue aggregates candidates, questions, and disputes and honours filters", () => {
  const home = mkdtempSync("/tmp/opencode/brain-review-");
  try {
    initVault(home);
    const db = openBrain(home);
    const now = Date.now();
    db.prepare(
      `INSERT INTO entity_candidate (id, left_id, right_id, score, reasons, status, created_at)
       VALUES ('cand_1', 'ent_a', 'ent_b', 0.8, '["surname: x"]', 'pending', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO entity (id, type, canonical_name, normalized, status, first_seen, last_seen)
       VALUES ('ent_a', 'person', 'Deborah Fashidah', 'deborah fashidah', 'active', ?, ?),
              ('ent_b', 'person', 'D. Fashidah', 'd fashidah', 'active', ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO question (id, type, priority, question, status, asked_at)
       VALUES ('q_1', 'contradiction', 2, 'Which name?', 'open', ?)`,
    ).run(now);
    const disputed = addEngram(db, { claim: "User's name is Imran." });
    setEngramStatus(db, disputed.id, "disputed");

    const all = reviewQueue(db, { limit: 5 });
    expect(all.counts).toEqual({ candidates: 1, questions: 1, disputes: 1, total: 3 });
    expect(all.candidates[0].left.name).toBe("Deborah Fashidah");
    expect(all.candidates[0].action).toContain("brain entity accept cand_1");
    expect(all.questions[0].question).toBe("Which name?");
    expect(all.disputes[0].id).toBe(disputed.id);

    const onlyQuestions = reviewQueue(db, { kind: "questions" });
    expect(onlyQuestions.candidates).toEqual([]);
    expect(onlyQuestions.disputes).toEqual([]);
    expect(onlyQuestions.counts.total).toBe(3);

    const capped = reviewQueue(db, { kind: "disputes", limit: 0 });
    expect(capped.disputes).toHaveLength(1);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
