import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import { addEngram } from "./memory.js";
import { hybridSearch } from "./hybrid.js";
import { upsertTrace } from "./trace.js";

test("semantic engram hits show the matched passage with the original claim's evidence", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-passages-");
  const db = openBrain(home);
  try {
    const claim = "orchard " + "filler ".repeat(600) + "\n\nMy automobile needs tires";
    const added = addEngram(db, { claim });
    const embed = async (text: string) => new Float32Array(/automobile|car/.test(text) ? [1, 0] : [0, 1]);
    const hits = await hybridSearch(db, "car", { kind: "engram", embed });
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe(added.id);
    expect(hits[0].evidence).toEqual(added.evidence);
    expect(hits[0].snippet).toContain("automobile");
    expect(hits[0].snippet).not.toContain("orchard");
    expect(db.query("SELECT claim FROM engram WHERE id=?").get(added.id)).toEqual({ claim });
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("semantic recall reaches the tail of old traces and deduplicates chunks", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-history-");
  const db = openBrain(home);
  try {
    addEngram(db, { claim: "seed" });
    const { source_id } = db.query("SELECT source_id FROM trace LIMIT 1").get() as { source_id: string };
    const id = upsertTrace(db, {
      sourceId: source_id, sessionId: "old", externalId: "one", startedAt: 1, userText: "question",
      assistantText: "filler ".repeat(350) + "automobile ".repeat(110),
    });
    for (let i = 0; i < 70; i++) {
      upsertTrace(db, { sourceId: source_id, sessionId: "new", externalId: `n${i}`,
        startedAt: i + 10, userText: `unrelated ${i}` });
    }
    const embed = async (text: string) => new Float32Array(/automobile|car/.test(text) ? [1, 0] : [0, 1]);
    const rows = await hybridSearch(db, "car", { embed, kind: "trace" });
    expect(rows.map(row => row.id)).toEqual([id]);
    expect(rows[0].snippet).toContain("automobile");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

for (const backend of ["sqlite", "postgres"]) {
  test.skipIf(backend === "postgres" && !process.env.BRAIN_TEST_POSTGRES_URL)(
    `${backend} feedback and vectors survive process restarts`, () => {
      const home = mkdtempSync("/tmp/opencode/brain-store-");
      try {
        const env = { ...process.env, BRAIN_HOME: home, BRAIN_VECTORS: "off",
          BRAIN_POSTGRES_NAMESPACE: crypto.randomUUID(),
          BRAIN_POSTGRES_URL: backend === "postgres" ? process.env.BRAIN_TEST_POSTGRES_URL : "" };
        const run = (code: string) => {
          const result = Bun.spawnSync([process.execPath, "-e", `
            import {retrievalStore} from "./core/src/retrieval-store.ts";
            const db = await retrievalStore();
            ${code}
            await db.close();
          `], { cwd: join(import.meta.dir, "../.."), env });
          if (result.exitCode) throw new Error(result.stderr.toString());
          return result.stdout.toString().trim();
        };
        run(`await db.vote("claim", false); await db.put("v", new Uint8Array([0,255,4]));`);
        expect(run(`console.log((await db.votes()).get("claim").useful, (await db.get("v")).join(","))`))
          .toBe("false 0,255,4");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
}
