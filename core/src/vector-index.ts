import { join } from "node:path";
import { cosineSimilarity } from "../../plugin/src/text/cosine.js";
import { brainHome, type BrainDb } from "./db.js";
import { digest } from "./ids.js";
import { retrievalStore } from "./retrieval-store.js";
import type { MemoryHit, SearchKind } from "./search.js";

export type Embed = (text: string) => Promise<Float32Array>;
type Chunk = Omit<MemoryHit, "score">;
type Lookup = (target: Float32Array, depth: number) => MemoryHit[];

const CHUNK_LENGTH = 800;
const CHUNK_STRIDE = 640;
const HNSW_MIN_CHUNKS = 64;
const SIMILARITY_THRESHOLD = 0.35;
const CHUNK_OVERSAMPLING = 4;
const model = process.env.BRAIN_VECTOR_MODEL || "Xenova/all-MiniLM-L6-v2";
const snapshots = new WeakMap<BrainDb, Map<string, Lookup>>();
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

function readChunks(db: BrainDb, kind: SearchKind, count: number): Chunk[] {
  const chunks: Chunk[] = [];
  function append(row: Chunk) {
    for (let start = 0; start < row.snippet.length; start += CHUNK_STRIDE) {
      const end = start + CHUNK_LENGTH;
      chunks.push({ ...row, snippet: row.snippet.slice(start, end) });
      if (end >= row.snippet.length) break;
    }
  }
  if (kind !== "trace") {
    const claims = db.query(`SELECT 'engram' AS type, id, kind, claim AS snippet, created_at AS at
      FROM engram WHERE status='active'`);
    for (const row of claims.iterate()) append(row as Chunk);
  }
  if (kind !== "engram" && count) {
    const traces = db.query(`SELECT 'trace' AS type, id, kind, started_at AS at,
      user_text || char(10) || coalesce(assistant_text,'') AS snippet
      FROM trace ORDER BY started_at DESC LIMIT ?`);
    for (const row of traces.iterate(count)) append(row as Chunk);
  }
  return chunks;
}

async function createLookup(chunks: Chunk[], vectors: Float32Array[]): Promise<Lookup> {
  if (chunks.length >= HNSW_MIN_CHUNKS) {
    try {
      const { Index, MetricKind } = await import("usearch");
      const index = new Index(vectors[0].length, MetricKind.Cos);
      vectors.forEach((vector, i) => index.add(BigInt(i), vector));
      return (target, depth) => {
        const matches = index.search(target, Math.min(chunks.length, depth), 1);
        return Array.from(matches.keys, (key, i) => ({
          ...chunks[Number(key)], score: 1 - matches.distances[i],
        }));
      };
    } catch (error) {
      console.error(`HNSW unavailable; using exact cosine: ${String(error)}`);
    }
  }
  return target => chunks.map((chunk, i) => ({ ...chunk, score: cosineSimilarity(target, vectors[i]) }))
    .sort((a, b) => b.score - a.score);
}

async function buildIndex(chunks: Chunk[], encode: Embed, ephemeral: boolean): Promise<Lookup> {
  const cache = await retrievalStore(ephemeral);
  try {
    const vectors: Float32Array[] = [];
    for (const chunk of chunks) {
      const key = digest(model, "q8-mean-v1", chunk.snippet);
      const stored = await cache.get(key);
      if (stored?.byteLength && stored.byteLength % Float32Array.BYTES_PER_ELEMENT === 0) {
        vectors.push(new Float32Array(Uint8Array.from(stored).buffer));
        continue;
      }
      const vector = await encode(chunk.snippet);
      await cache.put(key, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
      vectors.push(vector);
    }
    return await createLookup(chunks, vectors);
  } finally {
    await cache.close();
  }
}

async function getIndex(db: BrainDb, kind: SearchKind, embed?: Embed): Promise<Lookup | undefined> {
  const count = Number(process.env.BRAIN_TRACE_WINDOW ?? -1);
  if (!Number.isSafeInteger(count) || count < -1) throw new Error("invalid BRAIN_TRACE_WINDOW");
  const revision = JSON.stringify(db.query("SELECT data_version, total_changes() FROM pragma_data_version").get());
  const key = `${revision}:${kind}:${count}`;
  const indexes = snapshots.get(db) ?? new Map<string, Lookup>();
  const cached = embed ? undefined : indexes.get(key);
  if (cached) return cached;

  const chunks = readChunks(db, kind, count);
  if (!chunks.length) return undefined;
  const encode = embed ?? await (encoder ??= loadEncoder());
  const lookup = await buildIndex(chunks, encode, !!embed);
  if (embed) return lookup;

  for (const prior of indexes.keys()) {
    if (!prior.startsWith(`${revision}:`)) indexes.delete(prior);
  }
  indexes.set(key, lookup);
  snapshots.set(db, indexes);
  return lookup;
}

export async function indexVectors(db: BrainDb): Promise<void> {
  if (process.env.BRAIN_VECTORS === "off") throw new Error("Vector retrieval is disabled");
  await getIndex(db, "all");
}

export async function vectorCandidates(
  db: BrainDb, query: string, kind: SearchKind, depth: number, embed?: Embed,
): Promise<MemoryHit[]> {
  if (!embed && process.env.BRAIN_VECTORS === "off") return [];
  try {
    const lookup = await getIndex(db, kind, embed);
    if (!lookup) return [];
    const encode = embed ?? await (encoder ??= loadEncoder());
    const unique = new Map<string, MemoryHit>();
    for (const hit of lookup(await encode(query), depth * CHUNK_OVERSAMPLING)) {
      if (hit.score >= SIMILARITY_THRESHOLD && !unique.has(hit.id)) unique.set(hit.id, hit);
      if (unique.size >= depth) break;
    }
    return [...unique.values()];
  } catch (error) {
    encoder = undefined;
    console.error(`Vector search unavailable; using full text: ${String(error)}`);
    return [];
  }
}
