import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  acceptEntityCandidate,
  entityPairScore,
  findCandidate,
  generateEntityCandidates,
  listEntityCandidates,
  rejectEntityCandidate,
} from "./candidates.js";
import { openBrain } from "./db.js";
import { createEntity, getEntity, resolveEntity } from "./entities.js";
import { reindexFromVault } from "./reindex.js";
import { initVault, openVault } from "./vault.js";

test("entityPairScore rewards surname and initial matches but refuses cross-type pairs", () => {
  const person = {
    id: "e1",
    type: "person",
    canonical_name: "Deborah Fashidah",
    status: "active",
  } as never;
  const initial = {
    id: "e2",
    type: "person",
    canonical_name: "D. Fashidah",
    status: "active",
  } as never;
  const project = { id: "e3", type: "project", canonical_name: "Deborah Fashidah", status: "active" } as never;
  const merged = { id: "e4", type: "person", canonical_name: "Deborah Fashidah", status: "merged" } as never;

  const scored = entityPairScore(person, initial);
  expect(scored).not.toBeNull();
  expect(scored!.score).toBeGreaterThanOrEqual(0.6);
  expect(scored!.reasons.join(" ")).toContain("surname");
  expect(entityPairScore(person, project)).toBeNull();
  expect(entityPairScore(person, merged)).toBeNull();
  expect(entityPairScore(person, person)).toBeNull();
});

test("candidate generation is deterministic, deduplicated, and lists by score", () => {
  const home = mkdtempSync("/tmp/opencode/brain-candidates-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const deborah = createEntity(db, { type: "person", canonicalName: "Deborah Fashidah" }, vault);
    createEntity(db, { type: "person", canonicalName: "D. Fashidah" }, vault);
    createEntity(db, { type: "person", canonicalName: "Deb Fashidah" }, vault);
    createEntity(db, { type: "project", canonicalName: "PayProof" }, vault);

    const first = generateEntityCandidates(db);
    expect(first.entities).toBe(4);
    expect(first.pairs).toBeGreaterThanOrEqual(2);
    expect(first.created).toBe(first.pairs);

    const second = generateEntityCandidates(db);
    expect(second.created).toBe(0);
    expect(listEntityCandidates(db)).toHaveLength(first.pairs);

    const rows = listEntityCandidates(db);
    const scores = rows.map((row) => row.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(rows.every((row) => row.status === "pending")).toBe(true);
    expect(rows.some((row) => row.left.id === deborah.id || row.right.id === deborah.id)).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("accept merges the loser, deduplicates aliases, and stales competing pairs", () => {
  const home = mkdtempSync("/tmp/opencode/brain-candidates-accept-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const full = createEntity(db, { type: "person", canonicalName: "Deborah Fashidah" }, vault);
    const initial = createEntity(db, { type: "person", canonicalName: "D. Fashidah" }, vault);
    const short = createEntity(db, { type: "person", canonicalName: "Deb Fashidah" }, vault);
    generateEntityCandidates(db);
    expect(listEntityCandidates(db).length).toBe(3);

    const pair = listEntityCandidates(db).find(
      (row) =>
        (row.left.id === full.id && row.right.id === initial.id) ||
        (row.left.id === initial.id && row.right.id === full.id),
    )!;
    expect(pair).toBeTruthy();
    const result = acceptEntityCandidate(db, pair.id, { winner: full.id }, vault);
    expect(result.winner.id).toBe(full.id);
    expect(result.loser.id).toBe(initial.id);
    expect(getEntity(db, initial.id)?.status).toBe("merged");
    expect(getEntity(db, initial.id)?.merged_into).toBe(full.id);
    expect(resolveEntity(db, "D. Fashidah")?.id).toBe(full.id);

    const remaining = listEntityCandidates(db);
    expect(remaining.length).toBe(1);
    expect(remaining[0].left.id === short.id || remaining[0].right.id === short.id).toBe(true);
    expect(findCandidate(db, pair.id)?.status).toBe("accepted");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reject records the reason and keeps the pair dismissed", () => {
  const home = mkdtempSync("/tmp/opencode/brain-candidates-reject-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    createEntity(db, { type: "person", canonicalName: "Deborah Fashidah" }, vault);
    createEntity(db, { type: "person", canonicalName: "D. Fashidah" }, vault);
    generateEntityCandidates(db);
    const [pair] = listEntityCandidates(db);
    const rejected = rejectEntityCandidate(db, pair.id, "different people");
    expect(rejected.status).toBe("rejected");
    expect(rejected.reasons).toContain("rejected: different people");
    expect(listEntityCandidates(db)).toHaveLength(0);
    expect(() => acceptEntityCandidate(db, pair.id)).toThrow("rejected");
    expect(generateEntityCandidates(db).created).toBe(0);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reindex drops candidates that point at a removed entity", () => {
  const home = mkdtempSync("/tmp/opencode/brain-candidates-reindex-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const kept = createEntity(db, { type: "person", canonicalName: "Deborah Fashidah" }, vault);
    const ghost = createEntity(db, { type: "person", canonicalName: "D. Fashidah" }, vault);
    generateEntityCandidates(db);
    expect(listEntityCandidates(db)).toHaveLength(1);
    unlinkSync(join(home, "vault", "entities", "person", `${ghost.id}.md`));
    const report = reindexFromVault(db, vault);
    expect(report.entitiesRemoved).toBe(1);
    expect(getEntity(db, kept.id)).not.toBeNull();
    expect(listEntityCandidates(db)).toHaveLength(0);
    expect(listEntityCandidates(db, { status: "all" })).toHaveLength(0);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
