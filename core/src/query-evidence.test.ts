import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { openBrain } from "./db.js";
import { hybridSearch } from "./hybrid.js";
import { addEngram } from "./memory.js";
import { datedRevision, identifierPair, matchesSpeaker, promotePassages, replacementPair, supportingTurn } from "./query-evidence.js";
import { matchEngrams, type MemoryHit } from "./search.js";

const claim = (id: string, snippet: string, score = 1): MemoryHit =>
  ({ id, snippet, score, type: "engram", kind: "fact", at: 0 });

test("a replacement requires a matching subject, attribute and unambiguous prior version", () => {
  const old = claim("a", "North pass AB-14. Weekend access previously required a badge.");
  const next = claim("b", "North AB-14. Weekend access replaced by a mobile ticket.");
  const other = claim("c", "South pass AB-14. Weekend access required a badge.");
  const hits = [next, other, old];
  const query = "How do I get weekend access at North now?";
  expect(replacementPair(query, hits)).toEqual({ preferred: next, retired: old });
  expect(replacementPair("Before mobile tickets, how did North visitors enter?", hits))
    .toEqual({ preferred: old });
  expect(replacementPair("Compare original and new North weekend access", hits)).toBeUndefined();
  expect(replacementPair("North parking discounts today", hits)).toBeUndefined();
  expect(replacementPair(query, [next, other])).toBeUndefined();
  expect(replacementPair(query, [next, { ...old, snippet: old.snippet.replace("14", "15") }])).toBeUndefined();
  expect(replacementPair(query, [...hits, { ...old, id: "d" }])).toBeUndefined();
});

test("vector passage coverage requires nearby terms and preserves unrelated ranks", () => {
  const leader = claim("a", "copper pipe inventory");
  const near = claim("b", "Notes. ".repeat(120) + "copper pipe pressure test", 0.01);
  const far = claim("c", "copper " + "notes ".repeat(120) + "pressure", 0.01);
  promotePassages("copper pipe pressure", [near, far], [leader, near, far], 1);
  expect(near.score).toBeGreaterThan(leader.score);
  expect(far.score).toBe(0.01);
});

test("speaker matching distinguishes an attributed turn from a mention or mixed dialogue", () => {
  const query = "Where did Nadia study?";
  expect(matchesSpeaker(query, "09:30 Nadia: I studied in Rome.")).toBe(true);
  expect(matchesSpeaker(query, "Omar: Nadia lives in Rome.")).toBe(false);
  expect(matchesSpeaker(query, "Nadia: Hello. Omar: I studied in Rome.")).toBe(false);
});

test("a second turn must share topic evidence beyond the speaker and question", () => {
  const home = mkdtempSync("/tmp/opencode/brain-turn-");
  const db = openBrain(home);
  try {
    const text = "Nadia: My internship was at the coastal radar laboratory.";
    const first = addEngram(db, { claim: text });
    const support = addEngram(db, { claim: "Nadia: The coastal radar laboratory was in Naples." });
    addEngram(db, { claim: "Nadia: My internship ended in May." });
    addEngram(db, { claim: "Omar: I visited Nadia at the coastal radar laboratory in Oslo." });
    const query = "Where did Nadia do her internship?";
    const hits = [claim(first.id, text), claim("b", "other", 0.5), claim("c", "other", 0.1)];
    expect(supportingTurn(db, query, hits, 3)?.id).toBe(support.id);
    expect(supportingTurn(db, "How long was Nadia's internship?", hits, 3)).toBeUndefined();
    expect(supportingTurn(db, query, [hits[0], hits[1], claim("d", "other", 0.5)], 3)).toBeUndefined();
    addEngram(db, { claim: "Nadia: The coastal radar laboratory was in Venice." });
    expect(supportingTurn(db, query, hits, 3)).toBeUndefined();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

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
