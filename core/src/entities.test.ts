import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import {
  addEntityAlias,
  createEntity,
  entityAliases,
  entityEngrams,
  entityMentions,
  findEntity,
  getEntity,
  linkEngramEntity,
  listEntities,
  mergeEntity,
  resolveEntity,
  scanEntityMentions,
  unmergeEntity,
} from "./entities.js";
import { addEngram } from "./memory.js";
import { reindexFromVault, vaultDrift } from "./reindex.js";
import { upsertTrace } from "./trace.js";
import { initVault, openVault } from "./vault.js";

function trace(db: ReturnType<typeof openBrain>, externalId: string, userText: string): string {
  db.prepare("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test') ON CONFLICT(id) DO NOTHING").run();
  return upsertTrace(db, {
    sourceId: "src",
    sessionId: "s",
    externalId,
    userText,
    startedAt: 1,
    kind: "conversation",
  });
}

test("entities resolve by id, name, and alias, and survive reindex", () => {
  const home = mkdtempSync("/tmp/opencode/brain-entity-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const deborah = createEntity(
      db,
      { type: "person", canonicalName: "Deborah Fashidah", summary: "Design lead" },
      vault,
    );
    expect(deborah.created).toBe(true);
    expect(createEntity(db, { type: "person", canonicalName: "deborah fashidah" }, vault)).toEqual({
      id: deborah.id,
      created: false,
    });
    addEntityAlias(db, deborah.id, "Deborah", {}, vault);
    addEntityAlias(db, deborah.id, "Deb", {}, vault);
    expect(entityAliases(db, deborah.id)).toEqual(["Deb", "Deborah"]);
    expect(findEntity(db, deborah.id.slice(0, 10))?.id).toBe(deborah.id);

    const payproof = createEntity(db, { type: "project", canonicalName: "PayProof" }, vault);
    expect(findEntity(db, "PayProof")?.id).toBe(payproof.id);
    expect(() => addEntityAlias(db, payproof.id, "Deborah", {}, vault)).toThrow("already belongs to");

    const rebuilt = reindexFromVault(db, vault);
    expect(rebuilt.entities).toBe(2);
    expect(rebuilt.entityAliases).toBe(2);
    expect(entityAliases(db, deborah.id)).toEqual(["Deb", "Deborah"]);
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("merge and unmerge restore the exact original state", () => {
  const home = mkdtempSync("/tmp/opencode/brain-entity-merge-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const first = createEntity(db, { type: "person", canonicalName: "Deborah Fashidah" }, vault);
    const second = createEntity(db, { type: "person", canonicalName: "D. Fashidah" }, vault);
    addEntityAlias(db, first.id, "Deborah", {}, vault);
    const beforeFirst = getEntity(db, first.id);
    const beforeSecond = getEntity(db, second.id);

    const merged = mergeEntity(db, first.id, second.id, vault);
    expect(merged.source.status).toBe("merged");
    expect(resolveEntity(db, first.id).id).toBe(second.id);
    expect(listEntities(db, { status: "active" }).map((row) => row.id)).toEqual([second.id]);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const unmerged = unmergeEntity(db, first.id, vault);
    expect(unmerged.status).toBe("active");
    expect(unmerged.merged_into).toBeNull();
    expect(getEntity(db, first.id)).toEqual(beforeFirst);
    expect(getEntity(db, second.id)).toEqual(beforeSecond);
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("linking an engram writes the subject or object and survives reindex", () => {
  const home = mkdtempSync("/tmp/opencode/brain-entity-link-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const project = createEntity(db, { type: "project", canonicalName: "PayProof" }, vault);
    const engram = addEngram(db, { claim: "User is building PayProof", kind: "fact" }, vault);

    const linked = linkEngramEntity(db, engram.id, project.id, "object", vault);
    expect(linked.entityId).toBe(project.id);
    expect(entityEngrams(db, project.id).map((row) => row.id)).toEqual([engram.id]);
    expect(entityMentions(db, project.id)).toHaveLength(1);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    reindexFromVault(db, vault);
    expect((db.prepare("SELECT object_id FROM engram WHERE id = ?").get(engram.id) as { object_id: string }).object_id).toBe(
      project.id,
    );
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("alias scanning links known names across traces without pronoun guessing", () => {
  const home = mkdtempSync("/tmp/opencode/brain-entity-scan-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const deborah = createEntity(db, { type: "person", canonicalName: "Deborah Fashidah" }, vault);
    addEntityAlias(db, deborah.id, "Deborah", {}, vault);
    const first = trace(db, "t1", "I met Deborah Fashidah at the studio.");
    trace(db, "t2", "Deborah approved the redesign.");
    trace(db, "t3", "She approved it.");
    trace(db, "t4", "D. Fashidah sent notes.");

    const firstPass = scanEntityMentions(db, deborah.id);
    expect(firstPass.entities).toBe(1);
    expect(firstPass.mentions).toBe(2);
    const surfaces = entityMentions(db, deborah.id).map((row) => row.surface).sort();
    expect(surfaces).toEqual(["Deborah", "Deborah Fashidah"]);
    expect(entityMentions(db, deborah.id).every((row) => row.trace_id !== null)).toBe(true);
    expect(entityMentions(db, deborah.id).some((row) => row.trace_id === first)).toBe(true);

    const secondPass = scanEntityMentions(db, deborah.id);
    expect(secondPass.mentions).toBe(0);
    expect(getEntity(db, deborah.id)?.mention_count).toBe(2);
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI exposes entity add, list, show, merge, unmerge, link, and scan", () => {
  const home = mkdtempSync("/tmp/opencode/brain-entity-cli-");
  const cli = join(import.meta.dir, "../../cli/src/main.ts");
  const run = (...args: string[]) => {
    const result = Bun.spawnSync({
      cmd: [process.execPath, cli, ...args],
      env: { ...process.env, BRAIN_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  try {
    run("init");
    const created = JSON.parse(
      run("entity", "add", "Deborah Fashidah", "--type", "person", "--alias", "Deborah", "--summary", "Design lead", "--json"),
    );
    expect(created.created).toBe(true);
    expect(created.aliases).toEqual(["Deborah"]);
    expect(run("entity", "list").toString()).toContain("Deborah Fashidah");
    expect(run("entity", "show", "Deborah").toString()).toContain("Design lead");

    const other = JSON.parse(run("entity", "add", "D. Fashidah", "--type", "person", "--json"));
    run("entity", "merge", created.id, other.id);
    const listed = JSON.parse(run("entity", "list", "--status", "all", "--json"));
    expect(listed.map((row: { status: string }) => row.status).sort()).toEqual(["active", "merged"]);
    run("entity", "unmerge", created.id);
    expect(JSON.parse(run("entity", "list", "--json"))).toHaveLength(2);

    const engram = JSON.parse(run("add", "User is building PayProof", "--kind", "fact", "--json"));
    const project = JSON.parse(run("entity", "add", "PayProof", "--type", "project", "--json"));
    expect(project.id).toBeTruthy();
    run("entity", "link", "payproof", engram.id, "--as", "object");
    expect(JSON.parse(run("entity", "show", "PayProof", "--json")).engrams[0].id).toBe(engram.id);

    const scan = JSON.parse(run("entity", "scan", "--json"));
    expect(scan.entities).toBe(3);
    expect(run("reindex", "--check").toString()).toContain("drift       none");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reindex removes an unreferenced entity whose vault file is gone", () => {
  const home = mkdtempSync("/tmp/opencode/brain-entity-orphan-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const entity = createEntity(db, { type: "person", canonicalName: "Ghost" }, vault);
    createEntity(db, { type: "person", canonicalName: "Keeper" }, vault);
    addEntityAlias(db, entity.id, "Ghosty", {}, vault);
    unlinkSync(join(home, "vault", "entities", "person", `${entity.id}.md`));
    const report = reindexFromVault(db, vault);
    expect(report.entitiesRemoved).toBe(1);
    expect(getEntity(db, entity.id)).toBeNull();
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
