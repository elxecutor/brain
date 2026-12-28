#!/usr/bin/env bun
// Rebuild derived passages without modifying the vault or canonical trace database.
import { openBrain, brainHome, indexVectors } from "../core/src/index.ts";

const db = openBrain(brainHome(), { readonly: true });
try {
  await indexVectors(db);
  console.log("Vector cache ready");
} finally {
  db.close();
}
