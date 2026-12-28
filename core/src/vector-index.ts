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
const BATCH_SIZE = 8;
type Snapshot = { revision: string; settings: string; rows: Parent[]; lookup: Promise<Lookup> };
const snapshots = new WeakMap<BrainDb, Map<SearchKind, Snapshot>>();
type Encoder = {
  encode: Embed;
  batch?: (texts: string[]) => Promise<Float32Array[]>;
  count: CountTokens;
  capacity: number;
};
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
  return {
    encode, capacity, count: text => tokenizer.encode(text, { add_special_tokens: false }).length,
    async batch(texts) {
      const result = await extract(texts, { pooling: "mean", normalize: true });
      const data = result.data as Float32Array;
      const width = data.length / texts.length;
      if (!Number.isInteger(width) || !width) throw new Error("Invalid embedding batch");
      return texts.map((_, i) => data.subarray(i * width, (i + 1) * width));
    },
  };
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
  return (target, depth) => {
    // Rank distinct parents, retaining adjacent matches even for very long records.
    const winners = new Map<string, Match>();
    const scores = new Float64Array(chunks.length);
    const top: Match[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const score = scores[i] = cosineSimilarity(target, vectors[i]);
      if (!(score >= SIMILARITY_THRESHOLD) || (top.length === depth && score <= top[depth - 1].score)) continue;
      const chunk = chunks[i];
      const prior = winners.get(chunk.id);
      if (prior && prior.score >= score) continue;
      if (prior) top.splice(top.indexOf(prior), 1);
      const hit = { ...chunk, score };
      const at = top.findIndex(other => other.score < score);
      top.splice(at < 0 ? top.length : at, 0, hit);
      winners.set(hit.id, hit);
      if (top.length > depth) winners.delete(top.pop()!.id);
    }
    for (let i = 0; i < chunks.length; i++) {
      const best = winners.get(chunks[i].id);
      if (best && best.index !== chunks[i].index && scores[i] >= SIMILARITY_THRESHOLD) {
        top.push({ ...chunks[i], score: scores[i] });
      }
    }
    return top;
  };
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
    const unique = new Map<string, Float32Array | null>();
    async function cached(key: string) {
      if (!unique.has(key)) {
        const bytes = await cache.get(key);
        unique.set(key, bytes?.byteLength && bytes.byteLength % Float32Array.BYTES_PER_ELEMENT === 0
          ? new Float32Array(Uint8Array.from(bytes).buffer) : null);
      }
      return unique.get(key);
    }
    for (const row of rows) {
      const source = row.snippet;
      const spans = await store.spans(row.id, source, async prefix =>
        !!(await cached(digest(model, "q8-mean-v1", prefix))));
      spans.forEach(({ start, end }, index) => {
        chunks.push({ ...row, snippet: source.slice(start, end), source, spans, index });
      });
    }
    const keys = chunks.map(chunk => digest(model, "q8-mean-v1", chunk.snippet));
    const pending = new Map<string, string>();
    async function flush() {
      const texts = [...pending.values()];
      const encoded = encoder.batch && texts.length > 1
        ? await encoder.batch(texts) : [await encoder.encode(texts[0])];
      let i = 0;
      for (const key of pending.keys()) {
        const vector = encoded[i++];
        unique.set(key, vector);
        await cache.put(key, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
      }
      pending.clear();
    }
    for (const [i, key] of keys.entries()) {
      if (pending.has(key) || await cached(key)) continue;
      pending.set(key, chunks[i].snippet);
      if (!encoder.batch || pending.size >= BATCH_SIZE) await flush();
    }
    if (pending.size) await flush();
    return await createLookup(chunks, keys.map(key => unique.get(key)!));
  } finally {
    store?.close();
    await cache.close();
  }
}

async function getIndex(db: BrainDb, kind: SearchKind, embed?: Embed, rebuild = false): Promise<Lookup | undefined> {
  const count = Number(process.env.BRAIN_TRACE_WINDOW ?? -1);
  if (!Number.isSafeInteger(count) || count < -1) throw new Error("invalid BRAIN_TRACE_WINDOW");
  const revision = JSON.stringify(db.query("SELECT data_version, total_changes() FROM pragma_data_version").get());
  const settings = `${count}:${JSON.stringify(chunkSettings())}`;
  const indexes = snapshots.get(db) ?? new Map<SearchKind, Snapshot>();
  if (rebuild) indexes.clear();
  const cached = embed ? undefined : indexes.get(kind);
  if (cached?.settings === settings && cached.revision === revision) return cached.lookup;
  const rows = db.transaction(() => readParents(db, kind, count))();
  if (!rows.length) {
    if (!embed) indexes.delete(kind);
    return undefined;
  }
  if (cached?.settings === settings && cached.rows.length === rows.length && rows.every((row, i) => {
    const old = cached.rows[i];
    return row.id === old.id && row.kind === old.kind && row.type === old.type &&
      row.at === old.at && row.snippet === old.snippet;
  })) {
    cached.revision = revision;
    return cached.lookup;
  }
  // Injected test encoders have no model tokenizer.
  if (embed) return buildIndex(rows, {
    encode: embed, count: text => text.match(/\S+/g)?.length ?? 0, capacity: Infinity,
  }, true, false);
  const lookup = (encoder ??= loadEncoder()).then(codec => buildIndex(rows, codec, false, rebuild));
  indexes.set(kind, { revision, settings, rows, lookup });
  snapshots.set(db, indexes);
  try {
    return await lookup;
  } catch (error) {
    if (indexes.get(kind)?.lookup === lookup) indexes.delete(kind);
    throw error;
  }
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
