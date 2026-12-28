import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import { createEntity, addEntityAlias } from "./entities.js";
import { hybridSearch } from "./hybrid.js";
import { addEngram, setEngramStatus } from "./memory.js";
import { traverse } from "./relations.js";
import { upsertTrace } from "./trace.js";

const embed = async (text: string) => new Float32Array(
  /airplane|aircraft/.test(text) ? [1, 0] : [0, 0],
);

test("ranking feedback changes order without mutating memories", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-feedback-");
  const db = openBrain(home);
  try {
    addEngram(db, { claim: "Maple blue" });
    addEngram(db, { claim: "Maple gold" });
    const options = { kind: "engram" as const, embed };
    const [first, second] = await hybridSearch(db, "Maple", options);
    const feedback = new Map([[second.id, { useful: true, at: Date.now() }]]);
    expect((await hybridSearch(db, "Maple", { ...options, feedback }))[0].id).toBe(second.id);
    expect((await hybridSearch(db, "Maple", options))[0].id).toBe(first.id);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("aliases match active subject and object references exactly once", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-alias-");
  const db = openBrain(home);
  try {
    const entity = createEntity(db, { canonicalName: "Sample Group", type: "project" });
    addEntityAlias(db, entity.id, "Équipe Verte");
    const object = addEngram(db, { claim: "New assignment", objectId: entity.id });
    const both = addEngram(db, { claim: "Owns itself", objectId: entity.id, subjectId: entity.id });
    const stale = addEngram(db, { claim: "Old assignment", objectId: entity.id });
    setEngramStatus(db, stale.id, "retracted");
    const hits = await hybridSearch(db, "ÉQUIPE   VERTE", { kind: "engram", embed });
    expect(hits.map(hit => hit.id).sort()).toEqual([object.id, both.id].sort());
    const linked = traverse(db, entity.id, 1).filter(edge => edge.relation === "about");
    expect(linked.map(edge => edge.id).sort()).toEqual([object.id, both.id].sort());
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("partial matches favor broader coverage and newer equal-ranked records", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-partial-");
  const db = openBrain(home);
  try {
    const options = { kind: "engram" as const, embed };
    const old = addEngram(db, { claim: "Orchid owner is Liam" });
    const latest = addEngram(db, { claim: "Orchid owner is Mary" });
    db.run("UPDATE engram SET created_at=100 WHERE id=?", [old.id]);
    expect((await hybridSearch(db, "Orchid owner", options))[0].id).toBe(latest.id);
    const report = addEngram(db, { claim: "Garden reports describe an orchid" });
    const hits = await hybridSearch(db, "Where did the gardeners report orchids?", options);
    expect(hits[0].id).toBe(report.id);
    expect(await hybridSearch(db, "Does the unknown_identifier_555 exist?", options)).toEqual([]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("aliases, backlinks, corrections and historical lookups", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-edges-");
  const db = openBrain(home);
  try {
    const project = createEntity(db, { canonicalName: "Project Maple", type: "project" });
    addEntityAlias(db, project.id, "PM");
    const old = addEngram(db, { claim: "Use port 1234" });
    const next = addEngram(db, { claim: "Use port 9000", subjectId: project.id });
    setEngramStatus(db, old.id, "superseded", null, next.id);
    const current = await hybridSearch(db, "1234", { embed });
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ id: next.id, evidence: next.evidence });
    expect((await hybridSearch(db, "PM", { embed }))[0].id).toBe(next.id);
    expect((await hybridSearch(db, "1234", { kind: "trace", embed }))[0].id).toBe(old.evidence[0]);
    const graph = traverse(db, old.id);
    expect(graph.some(e => e.relation === "replaced_by" && e.id === next.id)).toBe(true);
    expect(graph.some(e => e.depth === 2 && e.id === project.id)).toBe(true);
    expect(traverse(db, next.evidence[0])[0].id).toBe(next.id);
    expect(() => traverse(db, next.id, 99)).toThrow();
    db.run("UPDATE engram SET valid_to=1 WHERE id=?", [next.id]);
    expect(await hybridSearch(db, "1234", { embed })).toEqual([]);
    const { source_id } = db.query("SELECT source_id FROM trace LIMIT 1").get() as { source_id: string };
    const trace = upsertTrace(db, {
      sourceId: source_id, sessionId: "s", externalId: "turn", userText: "airplane", startedAt: 100,
    });
    expect((await hybridSearch(db, "aircraft", { embed, kind: "trace" }))[0].id).toBe(trace);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("opt-in prompt hooks return cited claims and isolate sessions", () => {
  const home = mkdtempSync("/tmp/opencode/brain-hooks-");
  const db = openBrain(home);
  try {
    const item = addEngram(db, { claim: "Maple uses port 9000" });
    const env = { ...process.env, BRAIN_HOME: home, BRAIN_VECTORS: "off" };
    const claude = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../adapters/claude.ts")], {
      env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "Maple" })),
    });
    expect(JSON.parse(claude.stdout.toString()).hookSpecificOutput.additionalContext).toContain(item.evidence[0]);
    const result = Bun.spawnSync([process.execPath, "-e", `
      import adapter from "./adapters/opencode.ts";
      const hooks = await adapter();
      await hooks["chat.message"]({sessionID:"a"}, {parts:[{type:"text", text:"Maple"}]});
      for (const sessionID of ["b","a","a"]) {
        const output = {system:[]};
        await hooks["experimental.chat.system.transform"]({sessionID}, output);
        console.log(output.system.length);
      }
    `], { env, cwd: join(import.meta.dir, "../..") });
    expect(result.stdout.toString().trim()).toBe("0\n1\n0");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
