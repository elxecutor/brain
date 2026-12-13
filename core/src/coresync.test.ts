import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { syncCore } from "./coresync.js";
import { openBrain } from "./db.js";
import { addEngram, listCoreEntries, setCoreStatus } from "./memory.js";
import { reindexFromVault, vaultDrift } from "./reindex.js";
import { initVault, openVault } from "./vault.js";

test("core sync proposes identity facts, excludes negations, and stays drift-free", () => {
  const home = mkdtempSync("/tmp/opencode/brain-coresync-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    addEngram(db, { claim: "User's name is Imran", kind: "fact", predicate: "name", confidence: 0.95 }, vault);
    addEngram(db, { claim: "User lives in Lagos", kind: "fact", predicate: "lives_in", confidence: 0.9 }, vault);
    addEngram(
      db,
      { claim: "User does not work anywhere", kind: "fact", predicate: "employment_status", confidence: 0.95 },
      vault,
    );
    addEngram(db, { claim: "User has a CGPA of 4.67/5.0", kind: "fact", predicate: "cgpa", confidence: 0.5 }, vault);
    addEngram(db, { claim: "User is working on a project", kind: "task", predicate: "working_on", confidence: 0.9 }, vault);

    const dry = syncCore(db, vault, { minConfidence: 0.85 });
    expect(dry.applied).toBe(false);
    expect(dry.proposals.map((proposal) => proposal.label).sort()).toEqual(["location", "name"]);
    expect(listCoreEntries(db)).toHaveLength(0);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const applied = syncCore(db, vault, { apply: true });
    expect(applied.applied).toBe(true);
    expect(applied.created).toHaveLength(2);
    expect(applied.links).toBe(2);
    expect(listCoreEntries(db)).toHaveLength(2);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const rebuilt = reindexFromVault(db, vault);
    expect(rebuilt.core).toBe(2);
    expect(rebuilt.coreLinks).toBe(2);
    expect(listCoreEntries(db).map((entry) => entry.label).sort()).toEqual(["location", "name"]);
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const name: { id: string } = db
      .prepare("SELECT id FROM core_entry WHERE label = 'name'")
      .get() as { id: string };
    const retracted = setCoreStatus(db, name.id.slice(0, 8), "retracted", vault);
    expect(retracted.status).toBe("retracted");
    expect(vaultDrift(db, vault).inSync).toBe(true);
    const restored = setCoreStatus(db, name.id, "active", vault);
    expect(restored.status).toBe("active");
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
