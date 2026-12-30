import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { openBrain } from "./db.js";
import { hybridSearch } from "./hybrid.js";
import { addEngram } from "./memory.js";
import { datedRevision, identifierPair } from "./query-evidence.js";
import { matchEngrams, type MemoryHit } from "./search.js";

test("effective dates distinguish past rules, later rules and unrelated policies", () => {
  const hit = (id: string, snippet: string): MemoryHit =>
    ({ id, snippet, type: "engram", kind: "fact", at: 0, score: 1 });
  const old = hit("a", "Pine clinic 2021 visitor permit policy: use entrance D.");
  const update = hit("b", "Pine clinic revision effective 2023 replaces 2021 visitor permit rules. Use entrance A.");
  const staff = hit("c", "Pine clinic 2021 staff permit policy: use entrance C.");
  const hits = [staff, old, update];
  expect(datedRevision("Pine clinic entrance in 2021", hits)).toEqual({ preferred: old });
  expect(datedRevision("Pine clinic entrance in 2025", hits)).toEqual({ preferred: update, retired: old });
  expect(datedRevision("Compare Pine clinic entrance in 2021 and 2025", hits)).toBeUndefined();
  expect(datedRevision("Pine clinic staff permit in 2025", hits)).toBeUndefined();
  expect(datedRevision("Pine clinic entrance in 2025", [...hits, { ...old, id: "d" }])).toBeUndefined();
});

test("follow a shared identifier only with complementary evidence and a unique destination", () => {
  const home = mkdtempSync("/tmp/opencode/brain-code-");
  const db = openBrain(home);
  try {
    const a = addEngram(db, { claim: "Ash parcel dispatched by Morgan with tracking code TX-482." });
    const b = addEngram(db, { claim: "Morgan delivered TX-482 to warehouse ten." });
    const lookup = () => identifierPair(db, matchEngrams(db, "Ash", 10),
      ["morgan", "parcel", "tracking", "warehouse"]);
    expect(lookup()?.map(hit => hit.id)).toEqual([a.id, b.id]);
    addEngram(db, { claim: "Morgan delivered TX-482 to warehouse five." });
    expect(lookup()).toBeUndefined();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a leading name anchors a passage even when another sentence starts with a capital", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-leading-");
  const db = openBrain(home);
  try {
    const report = addEngram(db, { claim: "Background information. ".repeat(80) +
      "Aspen recorded twelve snow events at the summit." });
    for (let i = 0; i < 12; i++) addEngram(db, { claim: `Aspen snow forecast at summit ${i}.` });
    const hits = await hybridSearch(db, "Aspen snow forecast. How many summit events occurred?", {
      kind: "engram", limit: 3, embed: async () => new Float32Array([0, 0]),
    });
    expect(hits[0]?.id).toBe(report.id);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
