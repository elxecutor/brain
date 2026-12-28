import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("config", () => {
  it("preserves explicit overrides, nested defaults and the legacy language key", async () => {
    const config = await import("../plugin/dist/config.js");
    const dir = mkdtempSync(join(tmpdir(), "brain-config-"));
    try {
      mkdirSync(join(dir, ".opencode"));
      writeFileSync(join(dir, ".opencode", "brain.json"), JSON.stringify({
        embeddingModel: "Xenova/all-MiniLM-L6-v2",
        autoCaptureLanguage: "fr",
        chatMessage: { enabled: false, maxMemories: 0 },
        humanMemoryModel: { consolidation: { intervalHours: 8 } },
      }));
      config.initConfig(dir);
      expect(config.CONFIG).toMatchObject({
        language: "fr", embeddingDimensions: 384,
        chatMessage: { enabled: false, maxMemories: 0, injectOn: "first" },
        humanMemoryModel: { consolidation: { intervalHours: 8, pruneLinkStrengthFloor: 0.1 } },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      config.initConfig(dir);
    }
  });
  it("should load with defaults and expected shape", async () => {
    const { CONFIG } = await import("../plugin/dist/config.js");
    expect(CONFIG).toHaveProperty("storagePath");
    expect(CONFIG).toHaveProperty("embeddingModel");
    expect(CONFIG).toHaveProperty("similarityThreshold");
    expect(CONFIG).toHaveProperty("maxMemories");
    expect(CONFIG).toHaveProperty("humanMemoryModel");
    expect(CONFIG.humanMemoryModel.enabled).toBe(false);
  });
});
