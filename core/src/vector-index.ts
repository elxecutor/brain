import { join } from "node:path";
import { cosineSimilarity } from "../../plugin/src/text/cosine.js";
import { brainHome, type BrainDb } from "./db.js";
import { digest } from "./ids.js";
import { retrievalStore } from "./retrieval-store.js";
import type { MemoryHit, SearchKind } from "./search.js";
import { chunkStore } from "./chunk-store.js";
import { chunkSettings, type CountTokens, type ChunkSpan } from "./chunks.js";

export type Embed = (text: string) => Promise<Float32Array>;
type Parent = Omit<MemoryHit, "score">;
type Chunk = Parent & { source: string; spans: ChunkSpan[]; index: number };
type Match = Chunk & { score: number };
type Lookup = (target: Float32Array, depth: number) => Match[];

const HNSW_MIN_CHUNKS = 64;
const SIMILARITY_THRESHOLD = 0.35;
const CHUNK_OVERSAMPLING = 4;
const model = process.env.BRAIN_VECTOR_MODEL || "Xenova/all-MiniLM-L6-v2";
const snapshots = new WeakMap<BrainDb, Map<string, Lookup>>();
type Encoder = { encode: Embed; count: CountTokens; capacity: number };
let encoder: Promise<Encoder> | undefined;

async function loadEncoder(): Promise<Encoder> {
  const { pipeline } = await import("@huggingface/transformers");
  const extract = await pipeline("feature-extraction", model, {
    dtype: "q8",
    cache_dir: process.env.BRAIN_MODEL_CACHE || join(brainHome(), ".model-cache"),
  });
  const encode: Embed = async (text) => {
    const result = await extract(text, { pooling: "mean", normalize: true });
    return new Float32Array(result.data as Float32Array);
  };
  const tokenizer = extract.tokenizer;
  const capacity = Math.min(Number(tokenizer.model_max_length) || 512,
    model.endsWith("all-MiniLM-L6-v2") ? 256 : Infinity) - tokenizer.encode("").length;
  return { encode, capacity, count: text => tokenizer.encode(text, { add_special_tokens: false }).length };
}

function readParents(db: BrainDb, kind: SearchKind, count: number): Parent[] {
  const rows: Parent[] = [];
  if (kind !== "trace") {
    const claims = db.query(`SELECT 'engram' AS type, id, kind, claim AS snippet, created_at AS at
      FROM engram WHERE status='active'`);
    for (const row of claims.iterate()) rows.push(row as Parent);
  }
  if (kind !== "engram" && count) {
    const traces = db.query(`SELECT 'trace' AS type, id, kind, started_at AS at,
      user_text || char(10) || coalesce(assistant_text,'') AS snippet
      FROM trace ORDER BY started_at DESC LIMIT ?`);
    for (const row of traces.iterate(count)) rows.push(row as Parent);
  }
  return rows;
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

async function buildIndex(rows: Parent[], encoder: Encoder, ephemeral: boolean, rebuild: boolean): Promise<Lookup> {
  const options = chunkSettings();
  if (options.chunkTokens + (options.chunkSnapToBoundary ? options.chunkSnapMaxDrift : 0) > encoder.capacity) {
    throw new Error(`Chunk budget exceeds model capacity of ${encoder.capacity} tokens`);
  }
  const cache = await retrievalStore(ephemeral);
  let store: ReturnType<typeof chunkStore> | undefined;
  try {
    store = chunkStore(model, encoder.count, ephemeral, rebuild);
    const chunks: Chunk[] = [];
    for (const row of rows) {
      const source = row.snippet;
      const spans = await store.spans(row.id, source, async prefix =>
        !!(await cache.get(digest(model, "q8-mean-v1", prefix))));
      spans.forEach(({ start, end }, index) => {
        chunks.push({ ...row, snippet: source.slice(start, end), source, spans, index });
      });
    }
    const vectors: Float32Array[] = [];
    for (const chunk of chunks) {
      const key = digest(model, "q8-mean-v1", chunk.snippet);
      const stored = await cache.get(key);
      if (stored?.byteLength && stored.byteLength % Float32Array.BYTES_PER_ELEMENT === 0) {
        vectors.push(new Float32Array(Uint8Array.from(stored).buffer));
        continue;
      }
      const vector = await encoder.encode(chunk.snippet);
      await cache.put(key, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
      vectors.push(vector);
    }
    return await createLookup(chunks, vectors);
  } finally {
    store?.close();
    await cache.close();
  }
}

async function getIndex(db: BrainDb, kind: SearchKind, embed?: Embed, rebuild = false): Promise<Lookup | undefined> {
  const count = Number(process.env.BRAIN_TRACE_WINDOW ?? -1);
  if (!Number.isSafeInteger(count) || count < -1) throw new Error("invalid BRAIN_TRACE_WINDOW");
  const revision = JSON.stringify(db.query("SELECT data_version, total_changes() FROM pragma_data_version").get());
  const key = `${revision}:${kind}:${count}:${JSON.stringify(chunkSettings())}`;
  const indexes = snapshots.get(db) ?? new Map<string, Lookup>();
  const cached = embed || rebuild ? undefined : indexes.get(key);
  if (cached) return cached;

  const rows = readParents(db, kind, count);
  if (!rows.length) return undefined;
  // Injected test encoders have no model tokenizer.
  const codec: Encoder = embed
    ? { encode: embed, count: text => text.match(/\S+/g)?.length ?? 0, capacity: Infinity }
    : await (encoder ??= loadEncoder());
  const lookup = await buildIndex(rows, codec, !!embed, rebuild);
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
  await getIndex(db, "all", undefined, true);
}

export function mergeMatches(matches: Match[], depth: number, context: number): MemoryHit[] {
  const groups = new Map<string, { best: Match; indices: Set<number> }>();
  for (const hit of matches) {
    if (!(hit.score >= SIMILARITY_THRESHOLD)) continue;
    const group = groups.get(hit.id);
    if (group) group.indices.add(hit.index);
    else if (groups.size < depth) groups.set(hit.id, { best: hit, indices: new Set([hit.index]) });
  }
  return Array.from(groups.values(), ({ best, indices }) => {
    const { source, spans, index, ...hit } = best;
    let first = index, last = index;
    while (indices.has(first - 1)) first--;
    while (indices.has(last + 1)) last++;
    const start = spans[Math.max(0, first - context)].start;
    const end = spans[Math.min(spans.length - 1, last + context)].end;
    return { ...hit, snippet: source.slice(start, end) };
  });
}

export async function vectorCandidates(
  db: BrainDb, query: string, kind: SearchKind, depth: number, embed?: Embed,
): Promise<MemoryHit[]> {
  if (!embed && process.env.BRAIN_VECTORS === "off") return [];
  try {
    const lookup = await getIndex(db, kind, embed);
    if (!lookup) return [];
    const encode = embed ?? (await (encoder ??= loadEncoder())).encode;
    const context = Number(process.env.BRAIN_CHUNK_CONTEXT ?? 0);
    if (!Number.isSafeInteger(context) || context < 0) throw new Error("Invalid BRAIN_CHUNK_CONTEXT");
    return mergeMatches(lookup(await encode(query), depth * CHUNK_OVERSAMPLING), depth, context);
  } catch (error) {
    encoder = undefined;
    console.error(`Vector search unavailable; using full text: ${String(error)}`);
    return [];
  }
}
