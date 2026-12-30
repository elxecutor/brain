import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import { hybridSearch } from "./hybrid.js";
import { addEngram, setEngramStatus } from "./memory.js";
import { vectorCandidates, vectorRevision } from "./vector-index.js";

test("named evidence survives paraphrases and ambiguous links do not displace direct matches", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-named-");
  const db = openBrain(home);
  try {
    const add = (claim: string) => addEngram(db, { claim }).id;
    const search = (query: string) => hybridSearch(db, query, {
      kind: "engram", limit: 3, embed: async () => new Float32Array([0, 0]),
    });
    const report = add("Routine minutes. ".repeat(80) + "Riverton used a crane during the storm to retrieve the bell.");
    for (let i = 0; i < 8; i++) add(`District ${i} storm exercise: volunteers saved the bell.`);
    expect((await search("Which device saved the bell during storms in Riverton?"))[0].id).toBe(report);
    const site = add("Riverton contracts Maple & Reed for repairs.");
    const vendor = add("Maple & Reed daytime telephone number 555.");
    const query = "Which daytime telephone number belongs to the contractor in Riverton?";
    expect((await search(query)).slice(0, 2).map(hit => hit.id)).toEqual([vendor, site]);
    add("Maple & Reed daytime telephone number 666.");
    expect((await search(query)).slice(0, 2).map(hit => hit.id)).not.toEqual([vendor, site]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("explicit edition references affect current searches only and leave history intact", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-edition-");
  const db = openBrain(home);
  try {
    const prior = addEngram(db, { claim: "Draft edition: Elm library meetings start Tuesday." });
    const other = addEngram(db, { claim: "Draft edition: Elm library classes start Tuesday." });
    const current = addEngram(db, { claim: "Update superseding the draft edition: Elm library meetings start Friday." });
    const search = async (query: string) => (await hybridSearch(db, query, {
      kind: "engram", embed: async () => new Float32Array([1, 0]),
    })).map(hit => hit.id);
    const hits = await search("What happens now at Elm library?");
    expect(hits).toContain(current.id);
    expect(hits).toContain(other.id);
    expect(hits).not.toContain(prior.id);
    expect(await search("Compare previous and current Elm library meetings")).toContain(prior.id);
    expect(await search("Elm library meetings")).toContain(prior.id);
    const memo = addEngram(db, { claim: "Winter schedule for Elm library. Doors open at nine." });
    addEngram(db, { claim: "Correction for Elm library. Doors open at ten. Winter schedule is obsolete." });
    expect(await search("Elm library current opening hours")).not.toContain(memo.id);
    expect(await search("Elm library previous opening hours")).toContain(memo.id);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("manual evidence and its claim share an embedding in combined retrieval", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-shared-");
  const db = openBrain(home);
  try {
    addEngram(db, { claim: "Maple library" });
    const encoded: string[] = [];
    const hits = await vectorCandidates(db, "books", "all", 5, async text => {
      encoded.push(text);
      return new Float32Array([1, 0]);
    });
    expect(encoded).toEqual(["Maple library", "books"]);
    expect(hits.map(hit => hit.type)).toEqual(["engram", "trace"]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("partial search rescues long claims, follows unique names and preserves obsolete evidence", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-coverage-");
  const db = openBrain(home);
  try {
    const search = (query: string) => hybridSearch(db, query, {
      kind: "engram", limit: 3, embed: async () => new Float32Array([0, 0]),
    });
    const add = (claim: string) => addEngram(db, { claim }).id;
    const long = add("Routine minutes. ".repeat(130) + "Birch turbine requires ceramic bearings.");
    for (let i = 0; i < 15; i++) add(`BirchX turbine requires steel bearings ${i}.`);
    expect((await search("What bearings does the Birch turbine require?"))[0]?.id).toBe(long);
    const anchor = add("Birch station operator is Maple Transit.");
    const contact = add("Maple Transit night hotline 555.");
    expect((await search("Which night hotline serves the Birch station operator?"))
      .slice(0, 2).map(hit => hit.id)).toEqual([anchor, contact]);
    const previous = add("Birch station ticket office is upstairs.");
    const update = add("Correction for Birch station. The ticket office is downstairs. Old directions are obsolete.");
    const result = await search("Birch station current ticket office");
    expect(result[0].id).toBe(update);
    expect(result.map(hit => hit.id)).toContain(previous);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("vector revisions track only committed changes in the selected sources", () => {
  const home = mkdtempSync("/tmp/opencode/brain-revision-");
  const writer = openBrain(home);
  const reader = openBrain(home, { readonly: true });
  try {
    const { id } = addEngram(writer, { claim: "Maple" });
    const revision = () => vectorRevision(reader, "all", -1);
    const initial = revision();
    const claims = vectorRevision(reader, "engram", -1);
    writer.run("UPDATE engram SET confidence=0.5, claim=claim WHERE id=?", [id]);
    writer.run("UPDATE schema_meta SET value=value");
    expect(revision()).toBe(initial);
    writer.exec("BEGIN; UPDATE trace SET user_text='changed'; ROLLBACK");
    expect(revision()).toBe(initial);
    writer.run("UPDATE trace SET user_text='changed'");
    expect(revision()).not.toBe(initial);
    expect(vectorRevision(reader, "engram", -1)).toBe(claims);
    expect(vectorRevision(reader, "all", 0)).toBe(claims);
    setEngramStatus(writer, id, "retracted");
    expect(vectorRevision(reader, "engram", -1)).not.toBe(claims);
  } finally {
    reader.close();
    writer.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("exact search retains the strongest parents and only contiguous matching passages", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-heap-");
  const db = openBrain(home);
  try {
    const ids = Array.from({length: 15}, (_, i) => addEngram(db, { claim: `item${i}` }).id);
    const winner = addEngram(db, { claim: "prefix " + "filler ".repeat(70) + "\n\nmiddle " +
      "gap ".repeat(70) + "\n\nwinner" });
    const embed = async (text: string) => {
      if (text === "query" || text.includes("winner")) return new Float32Array([1, 0]);
      if (text.includes("middle")) return new Float32Array([0, 1]);
      const weight = Number(text.match(/^item(\d+)/)?.[1] ?? 1);
      return new Float32Array([weight, 2]);
    };
    const hits = await vectorCandidates(db, "query", "engram", 3, embed);
    expect(hits.map(hit => hit.id)).toEqual([winner.id, ids[14], ids[13]]);
    expect(hits[0].snippet).toContain("winner");
    expect(hits[0].snippet).not.toContain("prefix");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("semantic similarity breaks equal keyword scores regardless of insertion order", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-ties-");
  const db = openBrain(home);
  try {
    for (const item of ["plants", "books", "tires"]) addEngram(db, { claim: `Depot stores ${item}` });
    const embed = async (text: string) => new Float32Array(
      text.includes("wheels") || text.includes("tires") ? [1, 0] : [0, 1]);
    const hits = await hybridSearch(db, "Depot wheels", { kind: "engram", embed });
    expect(hits[0].snippet).toBe("Depot stores tires");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(!process.env.BRAIN_MODEL_CACHE)("shared vector builds stay fresh across external writes", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-freshness-");
  const previous = process.env.BRAIN_HOME;
  process.env.BRAIN_HOME = home;
  const writer = openBrain(home);
  const reader = openBrain(home, { readonly: true });
  try {
    const car = addEngram(writer, { claim: "My automobile needs new tires" });
    addEngram(writer, { claim: "The garden has green plants" });
    const search = () => vectorCandidates(reader, "car wheels", "engram", 3);
    const results = await Promise.all([search(), search()]);
    for (const hits of results) expect(hits[0]?.id).toBe(car.id);
    const combined = () => vectorCandidates(reader, "car wheels", "all", 8);
    expect((await combined()).some(hit => hit.id === car.id)).toBe(true);
    writer.run("UPDATE schema_meta SET value=value");
    expect((await search())[0]?.id).toBe(car.id);
    const exact = addEngram(writer, { claim: "car wheels" });
    expect((await combined()).some(hit => hit.id === exact.id)).toBe(true);
    expect((await search())[0]?.id).toBe(exact.id);
    setEngramStatus(writer, exact.id, "retracted");
    addEngram(writer, { claim: "The orchard has apple trees" });
    addEngram(writer, { claim: "The garden has yellow flowers" });
    expect((await combined()).some(hit => hit.id === exact.id)).toBe(false);
    expect((await search())[0]?.id).toBe(car.id);
    setEngramStatus(writer, car.id, "retracted");
    expect((await search()).some(hit => hit.id === car.id)).toBe(false);
    const next = addEngram(writer, { claim: "The automobile requires replacement tires" });
    expect((await search())[0]?.id).toBe(next.id);
    expect((await combined()).some(hit => hit.id === next.id)).toBe(true);
    for (let i = 0; i < 17; i++) {
      addEngram(writer, { claim: `Green garden plot ${i}` });
      expect((await combined()).some(hit => hit.id === next.id)).toBe(true);
    }
    const garden = await vectorCandidates(reader, "Green garden plot 0", "all", 8);
    expect(garden.some(hit => hit.snippet.trim() === "Green garden plot 0")).toBe(true);
  } finally {
    reader.close();
    writer.close();
    if (previous === undefined) delete process.env.BRAIN_HOME;
    else process.env.BRAIN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

test("identical passages share an embedding while distinct parents keep stable ranks", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-repeated-");
  const db = openBrain(home);
  try {
    const ids = Array.from({ length: 12 }, (_, i) =>
      addEngram(db, { claim: `common paragraph\n\nunique ${i}` }).id);
    let commonCalls = 0;
    const embed = async (text: string) => {
      if (text.trim() === "common paragraph") commonCalls++;
      return new Float32Array([1, 0]);
    };
    const hits = await vectorCandidates(db, "query", "engram", 2, embed);
    expect(commonCalls).toBe(1);
    expect(hits.map(hit => hit.id)).toEqual(ids.slice(0, 2));
    expect(hits[0].snippet).toBe("common paragraph\n\nunique 0");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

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
