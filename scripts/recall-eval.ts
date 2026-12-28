import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addEngram, brainHome, hybridSearch, openBrain, setEngramStatus } from "../core/src/index.js";

const home = mkdtempSync(join(tmpdir(), "brain-eval-"));
process.env.BRAIN_MODEL_CACHE ??= join(brainHome(), ".model-cache");
process.env.BRAIN_HOME = home;
const db = openBrain(home);
try {
  const cases = [
    ["My automobile needs new tires", "car wheels"],
    ["The office is closed on Sundays", "weekend workplace opening hours"],
    ["Use SSH key cedar_ed25519", "cedar_ed25519"],
    ["All patches need a pull request", "code review before merging"],
    ["Tea is my preferred beverage", "favorite drink"],
  ];
  const expected = cases.map(([claim, query]) => ({ query, id: addEngram(db, { claim }).id }));
  const prior = addEngram(db, { claim: "Staging endpoint is alder-v1" });
  const current = addEngram(db, { claim: "Staging endpoint is birch-v2" });
  setEngramStatus(db, prior.id, "superseded", null, current.id);
  expected.push({ query: "alder-v1", id: current.id });
  for (let i = 0; i < 70; i++) addEngram(db, { claim: `Warehouse bin ${i} contains ${100 + i} screws` });
  const timings: number[] = [];
  let found = 0, stale = 0;
  for (const { query, id } of expected) {
    const start = performance.now();
    const hits = await hybridSearch(db, query, { limit: 5 });
    timings.push(Math.round(performance.now() - start));
    const rank = hits.findIndex(hit => hit.id === id) + 1;
    if (rank) found++;
    stale += hits.filter(hit => hit.id === prior.id || hit.id === prior.evidence[0]).length;
    console.log(JSON.stringify({ query, rank: rank || null }));
  }
  console.log(JSON.stringify({ found, total: expected.length, stale, timingsMs: timings }));
  if (stale) process.exitCode = 1;
} finally {
  db.close();
  rmSync(home, { recursive: true, force: true });
}
