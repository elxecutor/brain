import { Database } from "bun:sqlite";
import { join } from "node:path";
import { cosineSimilarity } from "../../plugin/src/text/cosine.js";
import { brainHome, type BrainDb } from "./db.js";
import { digest } from "./ids.js";
import { searchMemory, type MemoryHit, type SearchKind } from "./search.js";

type Embed = (text: string) => Promise<Float32Array>;
const model = process.env.BRAIN_VECTOR_MODEL || "Xenova/all-MiniLM-L6-v2";
let encoder: Promise<Embed> | undefined;

async function loadEncoder(): Promise<Embed> {
  const { pipeline } = await import("@huggingface/transformers");
  const extract = await pipeline("feature-extraction", model, {
    dtype: "q8",
    cache_dir: process.env.BRAIN_MODEL_CACHE || join(brainHome(), ".model-cache"),
  });
  return async (text) => {
    const result = await extract(text, { pooling: "mean", normalize: true });
    return new Float32Array(result.data as Float32Array);
  };
}

async function semantic(db: BrainDb, query: string, embed?: Embed): Promise<MemoryHit[]> {
  const rows = db.query(`SELECT id, kind, claim AS snippet, created_at AS at
    FROM engram WHERE status = 'active'`).all() as Omit<MemoryHit, "type" | "score">[];
  if (!rows.length) return [];
  const encode = embed ?? await (encoder ??= loadEncoder());
  const target = await encode(query);
  const cache = new Database(embed ? ":memory:" : join(brainHome(), "vectors.db"));
  try {
    cache.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, data BLOB NOT NULL)");
    const get = cache.query("SELECT data FROM vectors WHERE key=?");
    const put = cache.query("INSERT OR REPLACE INTO vectors VALUES (?, ?)");
    const hits: MemoryHit[] = [];
    for (const row of rows) {
      const key = digest(model, "q8-mean-v1", row.snippet);
      const stored = get.get(key) as { data: Uint8Array } | null;
      let vector: Float32Array;
      if (stored && stored.data.byteLength === target.byteLength) {
        vector = new Float32Array(Uint8Array.from(stored.data).buffer);
      } else {
        vector = await encode(row.snippet);
        put.run(key, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
      }
      const score = cosineSimilarity(target, vector);
      if (score >= 0.35) hits.push({ ...row, type: "engram", score });
    }
    return hits.sort((a, b) => b.score - a.score);
  } finally {
    cache.close();
  }
}

export async function hybridSearch(
  db: BrainDb,
  query: string,
  options: { kind?: SearchKind; limit?: number; embed?: Embed } = {},
): Promise<MemoryHit[]> {
  const { kind = "all", limit = 10, embed } = options;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid search limit");
  if (!query.trim()) return [];
  const depth = limit * 3;
  const lists = [searchMemory(db, query, { kind, limit: depth })];
  if (!lists[0].length && /\s/.test(query.trim())) {
    lists[0] = searchMemory(db, query, { kind, limit: depth, partial: true });
  }
  if (kind !== "trace" && (embed || process.env.BRAIN_VECTORS !== "off")) {
    try {
      lists.push((await semantic(db, query, embed)).slice(0, depth));
    } catch (error) {
      encoder = undefined;
      console.error(`Vector search unavailable; using full text: ${String(error)}`);
    }
  }
  const ranked = new Map<string, MemoryHit>();
  for (const list of lists) {
    list.forEach((hit, index) => {
      const score = (ranked.get(hit.id)?.score ?? 0) + 1 / (61 + index);
      ranked.set(hit.id, { ...hit, score });
    });
  }
  return [...ranked.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
