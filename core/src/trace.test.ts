import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { openBrain } from "./db.js";
import { digest } from "./ids.js";
import { searchTraces, upsertTrace } from "./trace.js";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

test("incomplete replay preserves the answer, its hash, and extraction state", () => {
  const home = mkdtempSync("/tmp/opencode/brain-trace-test-");
  homes.push(home);
  const db = openBrain(home);
  try {
    db.prepare("INSERT INTO source (id, kind, host) VALUES (?, ?, ?)").run("source", "test", "test");
    const input = {
      sourceId: "source",
      sessionId: "session",
      externalId: "turn",
      userText: "question",
      assistantText: "original response",
      startedAt: 1,
    };
    const id = upsertTrace(db, input);
    db.prepare("UPDATE trace SET extraction = 'done' WHERE id = ?").run(id);
    upsertTrace(db, { ...input, assistantText: null });
    const row = db.prepare("SELECT assistant_text, content_hash, extraction FROM trace WHERE id = ?").get(id);
    expect(row).toEqual({
      assistant_text: "original response",
      content_hash: digest("question", "original response"),
      extraction: "done",
    });
    upsertTrace(db, { ...input, assistantText: "original" });
    expect((db.prepare("SELECT assistant_text FROM trace WHERE id = ?").get(id) as { assistant_text: string }).assistant_text).toBe("original response");
    db.prepare("UPDATE trace SET truncated = 1 WHERE id = ?").run(id);
    upsertTrace(db, { ...input, assistantText: "replacement response" });
    expect((db.prepare("SELECT truncated FROM trace WHERE id = ?").get(id) as { truncated: number }).truncated).toBe(0);
    expect((db.prepare("SELECT extraction FROM trace WHERE id = ?").get(id) as { extraction: string }).extraction).toBe("pending");
    expect(searchTraces(db, "original")).toHaveLength(0);
    expect(searchTraces(db, "replacement")).toHaveLength(1);
  } finally {
    db.close();
  }
});
