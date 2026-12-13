import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { openBrain } from "./db.js";
import { extractRules, ruleHits } from "./extract.js";
import { initVault, openVault } from "./vault.js";
import { upsertTrace } from "./trace.js";

function source(db: ReturnType<typeof openBrain>): void {
  db.prepare("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test')").run();
}

function turn(
  db: ReturnType<typeof openBrain>,
  externalId: string,
  userText: string,
  assistantText: string | null = null,
  startedAt = 1,
): string {
  return upsertTrace(db, {
    sourceId: "src",
    sessionId: "s",
    externalId,
    userText,
    assistantText,
    startedAt,
    kind: "conversation",
  });
}

test("rule hits are self-contained and reject pronoun objects", () => {
  const hits = ruleHits(
    "My name is Imran. I work at Acme. I live in Kuala Lumpur. I prefer dark mode. I don't like coffee. I use Bun. I like it.",
  );
  const claims = hits.map((hit) => hit.claim);
  expect(claims).toContain("User's name is Imran");
  expect(claims).toContain("User works at Acme");
  expect(claims).toContain("User lives in Kuala Lumpur");
  expect(claims).toContain("User prefers dark mode");
  expect(claims).toContain("User dislikes coffee");
  expect(claims).toContain("User uses Bun");
  expect(claims).not.toContain("User likes it");
  expect(hits.find((hit) => hit.claim === "User dislikes coffee")?.polarity).toBe("negative");
  expect(hits.every((hit) => !/\b(he|she|it|they|this|that)\b/i.test(hit.claim))).toBe(true);
});

test("rule extraction writes evidence-backed engrams once and marks the trace", () => {
  const home = mkdtempSync("/tmp/opencode/brain-extract-");
  try {
    initVault(home);
    const db = openBrain(home);
    source(db);
    const traceId = turn(
      db,
      "t1",
      "My name is Imran. I work at Acme. I prefer dark mode.",
      "I love misleading assistant text.",
    );
    const vault = openVault(home);

    const report = extractRules(db, vault, { limit: 10 });
    expect(report.traces).toBe(1);
    expect(report.claims).toBe(3);
    expect(report.created).toBe(3);
    expect(report.errors).toBe(0);
    expect(report.runId).toStartWith("ext_");

    const rows = db.prepare("SELECT * FROM engram ORDER BY claim").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.origin === "rule")).toBe(true);
    expect(rows.every((row) => row.extraction_run_id === report.runId)).toBe(true);
    expect(rows.some((row) => String(row.claim).includes("misleading"))).toBe(false);
    for (const row of rows) {
      const evidence = db
        .prepare("SELECT trace_id FROM engram_evidence WHERE engram_id = ?")
        .all(String(row.id)) as Array<{ trace_id: string }>;
      expect(evidence).toEqual([{ trace_id: traceId }]);
    }
    expect((db.prepare("SELECT extraction FROM trace WHERE id = ?").get(traceId) as { extraction: string }).extraction).toBe(
      "rule",
    );

    const again = extractRules(db, vault, { limit: 10 });
    expect(again.traces).toBe(0);
    expect(again.created).toBe(0);

    const forced = extractRules(db, vault, { limit: 10, force: true });
    expect(forced.traces).toBe(1);
    expect(forced.created).toBe(0);
    expect(forced.linked).toBe(3);
    expect((db.prepare("SELECT COUNT(*) AS n FROM engram").get() as { n: number }).n).toBe(3);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("dry run reports claims without writing", () => {
  const home = mkdtempSync("/tmp/opencode/brain-extract-dry-");
  try {
    const db = openBrain(home);
    source(db);
    const traceId = turn(db, "t1", "I study at State University.");
    const report = extractRules(db, null, { limit: 10, dryRun: true });
    expect(report.claims).toBe(1);
    expect(report.created).toBe(0);
    expect(report.runId).toBeNull();
    expect((db.prepare("SELECT COUNT(*) AS n FROM engram").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM extraction_run").get() as { n: number }).n).toBe(0);
    expect(
      (db.prepare("SELECT extraction FROM trace WHERE id = ?").get(traceId) as { extraction: string }).extraction,
    ).toBe("pending");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
