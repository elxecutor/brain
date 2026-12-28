import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { chunkSettings, splitChunks } from "./chunks.js";
import { mergeMatches } from "./vector-index.js";
import { chunkStore } from "./chunk-store.js";

const words = (text: string) => text.match(/\S+/g)?.length ?? 0;
const settings = { chunkTokens: 8, chunkOverlapTokens: 0, chunkSnapToBoundary: true, chunkSnapMaxDrift: 1 };

test("author boundaries keep soft wraps, nested bullets and fenced code intact", () => {
  const parts = ["first\nsoft wrap\n\n", "# Heading\n", "- top\n  - nested\n", "1. next\n",
    "---\n", "```ts\n# x\n\n- y\n```\n", "after"];
  const text = parts.join("");
  expect(splitChunks(text, words, settings).map(s => text.slice(s.start, s.end))).toEqual(parts);
  expect(splitChunks(text, words, { ...settings, chunkSnapToBoundary: false }))
    .toHaveLength(Math.ceil(words(text) / settings.chunkTokens));
});

test("long fences use top-level comment sections and sparse fences slide", () => {
  const text = "```\n// a\nx y z\n// b\nx y z\n```\n";
  const spans = splitChunks(text, words, settings);
  expect(spans.some(s => s.start === text.indexOf("// b"))).toBe(true);
  const sparse = splitChunks("```\n" + "x ".repeat(30) + "\n```", words, settings);
  expect(sparse.length).toBeGreaterThan(2);
  expect(sparse.every(s => s.chunk_tokens <= 9)).toBe(true);
});

test("overlap and context use source offsets without repeating text", () => {
  const source = Array.from({ length: 24 }, (_, i) => `word${i}`).join(" ");
  const spans = splitChunks(source, words, { ...settings, chunkOverlapTokens: 2 });
  expect(words(source.slice(spans[1].start, spans[0].end))).toBe(2);
  const matches = [1, 2].map(index => ({
    id: "parent", type: "trace" as const, at: 0, kind: "conversation", score: 1,
    source, spans, index, snippet: source.slice(spans[index].start, spans[index].end),
  }));
  expect(mergeMatches(matches, 1, 0)[0].snippet).toBe(source.slice(spans[1].start, spans[2].end));
  expect(mergeMatches(matches, 1, 1).map(h => h.snippet)).toEqual([source]);
});

test("Unicode window edges stay intact and snap drift is bounded", () => {
  const chars = (text: string) => Array.from(text).length;
  const text = "😀".repeat(9) + " " + "界".repeat(12);
  const spans = splitChunks(text, chars, settings);
  expect(spans[0].chunk_tokens).toBe(9);
  expect(spans.map(s => text.slice(s.start, s.end)).join("")).toBe(text);
  expect(spans.every(s => s.chunk_tokens <= 9)).toBe(true);
});

test("preserve old cached windows until explicit migration and reject model drift", async () => {
  const home = mkdtempSync("/tmp/opencode/chunk-store-");
  const old = process.env.BRAIN_HOME;
  process.env.BRAIN_HOME = home;
  const text = "one two three four five ".repeat(60);
  const legacy = async () => true;
  try {
    const a = chunkStore("first", words, false, false);
    expect((await a.spans("id", text, legacy))[0].end).toBe(800);
    a.close();
    const b = chunkStore("second", words, false, false);
    await expect(b.spans("id", text, legacy)).rejects.toThrow("index-vectors");
    b.close();
    const c = chunkStore("second", words, false, true);
    const spans = await c.spans("id", text, legacy);
    expect(spans[0].chunk_tokens).toBe(chunkSettings().chunkTokens);
    c.close();
    const d = chunkStore("second", () => { throw new Error("unexpected tokenization"); }, false, false);
    expect((await d.spans("id", text, legacy))[0].end).toBe(spans[0].end);
    d.close();
  } finally {
    if (old === undefined) delete process.env.BRAIN_HOME;
    else process.env.BRAIN_HOME = old;
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(!process.env.BRAIN_MODEL_CACHE)("MiniLM tokenizer bounds dense punctuation before embedding", async () => {
  const { AutoTokenizer } = await import("@huggingface/transformers");
  const tokenizer = await AutoTokenizer.from_pretrained("Xenova/all-MiniLM-L6-v2", {
    cache_dir: process.env.BRAIN_MODEL_CACHE, local_files_only: true,
  });
  const count = (s: string) => tokenizer.encode(s, { add_special_tokens: false }).length;
  const text = "a,b;c:".repeat(110) + " tail";
  const spans = splitChunks(text, count);
  expect(spans.length).toBeGreaterThan(3);
  expect(spans.at(-1)?.end).toBe(text.length);
  for (const s of spans) expect(tokenizer.encode(text.slice(s.start, s.end)).length).toBeLessThanOrEqual(212);
});
