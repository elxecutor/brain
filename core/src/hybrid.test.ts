import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import { hybridSearch } from "./hybrid.js";
import { addEngram, setEngramStatus } from "./memory.js";

test("semantic neighbors supplement a precise text match without displacing it", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-precision-");
  const db = openBrain(home);
  try {
    const exact = addEngram(db, { claim: "Deploy frosted-712" });
    const related = addEngram(db, { claim: "Release the build" });
    const embed = async (text: string) => new Float32Array(text.startsWith("Deploy") ? [0, 1] : [1, 0]);
    const hits = await hybridSearch(db, "frosted-712", { kind: "engram", embed });
    expect(hits.map(hit => hit.id)).toEqual([exact.id, related.id]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("rank fusion counts one hit per record per list before applying feedback", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-ranking-");
  const db = openBrain(home);
  try {
    const { id } = addEngram(db, { claim: `maple ${"x".repeat(1500)}` });
    const embed = async () => new Float32Array([1, 0]);
    const options = { kind: "engram" as const, embed };
    const hits = await hybridSearch(db, "maple", options);
    expect(hits.map(hit => hit.id)).toEqual([id]);
    expect(hits[0].score).toBeCloseTo(1.45 / 61, 10);
    const feedback = new Map([[id, { useful: false, at: Date.now() - 86400000 }]]);
    const adjusted = await hybridSearch(db, "maple", { ...options, feedback });
    expect(adjusted[0].score).toBeCloseTo(hits[0].score * 0.75, 6);
    expect(await hybridSearch(db, "  ", options)).toEqual([]);
    await expect(hybridSearch(db, "maple", { ...options, limit: 0 })).rejects.toThrow("invalid search limit");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("semantic recall, lexical fallback, global cap and retractions", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-vector-");
  const db = openBrain(home);
  try {
    const car = addEngram(db, { claim: "red automobile" });
    addEngram(db, { claim: "blue bicycle" });
    const embed = async (text: string) => new Float32Array(text.includes("bicycle") ? [0, 1] : [1, 0]);
    const hits = await hybridSearch(db, "car", { embed });
    expect(hits.map(hit => hit.id)).toEqual([car.id]);
    const exact = await hybridSearch(db, "red", { embed, limit: 1 });
    expect(exact.map(hit => hit.id)).toEqual([car.id]);
    expect(exact[0].score).toBeGreaterThan(hits[0].score);
    const fallback = await hybridSearch(db, "red", {
      kind: "engram", embed: async () => { throw new Error("offline"); },
    });
    expect(fallback[0].id).toBe(car.id);
    const partial = await hybridSearch(db, "bicycle unknown", { kind: "trace", embed });
    expect(partial[0].snippet).toContain("bicycle");
    setEngramStatus(db, car.id, "retracted");
    expect(await hybridSearch(db, "red", { kind: "engram", embed })).toEqual([]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("plugin migration reads only permanent facts and is repeatable", () => {
  const home = mkdtempSync("/tmp/opencode/brain-plugin-");
  try {
    const path = join(home, "old.db");
    const old = new Database(path);
    old.exec(`CREATE TABLE memories(content TEXT, created_at INTEGER, tier TEXT);
      INSERT INTO memories VALUES ('permanent', 1, 'neocortex'), ('temporary', 2, 'hippocampus')`);
    old.close();
    const run = (...args: string[]) => {
      const child = Bun.spawnSync({
        cmd: [process.execPath, join(import.meta.dir, "../../cli/src/main.ts"), "import", "plugin", "--db", path, ...args],
        env: { ...process.env, BRAIN_HOME: home },
      });
      if (child.exitCode) throw new Error(child.stderr.toString());
      return JSON.parse(child.stdout.toString());
    };
    expect(run("--dry-run")).toMatchObject({ eligible: 1, added: 0 });
    expect(run().added).toBe(1);
    expect(run().added).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
