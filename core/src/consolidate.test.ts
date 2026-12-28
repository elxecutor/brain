import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { consolidateDedupe } from "./consolidate.js";
import { openBrain } from "./db.js";
import { addEngram, getEngram } from "./memory.js";
import { reindexFromVault, vaultDrift } from "./reindex.js";
import { upsertTrace } from "./trace.js";
import { initVault, openVault } from "./vault.js";

function trace(db: ReturnType<typeof openBrain>, externalId: string): string {
  db.prepare("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test') ON CONFLICT(id) DO NOTHING").run();
  return upsertTrace(db, {
    sourceId: "src",
    sessionId: "s",
    externalId,
    userText: `turn ${externalId}`,
    startedAt: 1,
    kind: "conversation",
  });
}

test("dedupe merges identical claims and retires the loser", () => {
  const home = mkdtempSync("/tmp/opencode/brain-consolidate-");
  try {
    initVault(home);
    const db = openBrain(home);
    const vault = openVault(home);
    const first = trace(db, "t1");
    const second = trace(db, "t2");

    const low = addEngram(
      db,
      {
        claim: "User is working on an air quality project",
        kind: "fact",
        predicate: "working_on",
        objectText: "air quality",
        confidence: 0.5,
        origin: "llm",
        evidence: [first],
      },
      vault,
    );
    const high = addEngram(
      db,
      {
        claim: "User is working on an air quality project",
        kind: "fact",
        predicate: "building_project",
        objectText: "air quality",
        confidence: 0.9,
        origin: "llm",
        evidence: [second],
      },
      vault,
    );
    expect(low.id).not.toBe(high.id);

    const dry = consolidateDedupe(db, vault, { dryRun: true });
    expect(dry.groups).toBe(1);
    expect(dry.merged).toBe(0);
    expect(dry.runId).toBeNull();
    expect(getEngram(db, low.id)?.status).toBe("active");
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const report = consolidateDedupe(db, vault);
    expect(report.groups).toBe(1);
    expect(report.merged).toBe(1);
    expect(report.retired).toBe(1);
    expect(report.errors).toBe(0);
    expect(report.runId).toStartWith("con_");

    const canonical = getEngram(db, high.id);
    const loser = getEngram(db, low.id);
    expect(canonical?.status).toBe("active");
    expect(loser?.status).toBe("superseded");
    expect(loser?.superseded_by).toBe(high.id);
    expect(new Set(canonical?.evidence)).toEqual(new Set([first, second]));
    expect(vaultDrift(db, vault).inSync).toBe(true);

    const again = consolidateDedupe(db, vault);
    expect(again.groups).toBe(0);
    expect(again.merged).toBe(0);

    const rebuilt = reindexFromVault(db, vault);
    expect(rebuilt.engrams).toBe(2);
    expect(getEngram(db, high.id)?.status).toBe("active");
    expect(getEngram(db, low.id)?.status).toBe("superseded");
    expect(new Set(getEngram(db, high.id)?.evidence)).toEqual(new Set([first, second]));
    expect(vaultDrift(db, vault).inSync).toBe(true);
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
