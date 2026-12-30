import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cosineSimilarity } from "./cosine.js";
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
type Lookup = (target: Float32Array, depth: number, context: number) => MemoryHit[];

const HNSW_MIN_CHUNKS = 64;
const SIMILARITY_THRESHOLD = 0.35;
const CHUNK_OVERSAMPLING = 4;
const model = process.env.BRAIN_VECTOR_MODEL || "Xenova/all-MiniLM-L6-v2";
const BATCH_SIZE = 8;
const MAX_APPEND_PARTS = 16;
const MAX_APPEND_PARENTS = 32;
type Snapshot = {
  revision: string;
  settings: string;
  lookup: Promise<Lookup>;
  rows: Parent[];
  parts: Promise<Lookup>[];
  pending: Parent[];
};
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
    // Avoid a synthetic trailing newline on one-sided traces. A claim and
    // its identical manual evidence then share the same embedding cache key.
    const traces = db.query(`SELECT 'trace' AS type, id, kind, started_at AS at,
      CASE WHEN coalesce(assistant_text,'')='' THEN user_text
           ELSE user_text || char(10) || assistant_text END AS snippet
      FROM trace ORDER BY started_at DESC LIMIT ?`);
    for (const row of traces.iterate(count)) rows.push(row as Parent);
  }
  return rows;
}

// Keys in USearch are positions. Hash the ordered vector bytes so even a
// reordered or re-embedded snapshot cannot reuse the wrong graph.
async function createLookup(chunks: Chunk[], vectors: Float32Array[], slot?: SearchKind, rebuild = false): Promise<Lookup> {
  if (chunks.length >= HNSW_MIN_CHUNKS) {
    try {
      const { Index, MetricKind } = await import("usearch");
      const dimensions = vectors[0].length;
      const fresh = () => new Index(dimensions, MetricKind.Cos);
      let index = fresh();
      const path = slot && join(brainHome(), `vectors-${slot}.usearch`);
      const hash = createHash("sha256").update(`cos-v1:${dimensions}:`);
      if (path) for (const vector of vectors) hash.update(vector);
      const checksum = async (file: string) => {
        const state = hash.copy();
        for await (const bytes of createReadStream(file)) state.update(bytes);
        return state.digest("hex");
      };
      let loaded = false;
      if (path && !rebuild) {
        // Pin the inode through verification and loading across concurrent rebuilds.
        const pinned = `${path}.${randomUUID()}`;
        try {
          linkSync(path, pinned);
          if (readFileSync(`${path}.sha256`, "utf8") === await checksum(pinned)) {
            index.load(pinned);
            loaded = index.size() === chunks.length && index.dimensions() === dimensions;
          }
        } catch { /* Missing or incompatible disposable cache. */ }
        finally { rmSync(pinned, { force: true }); }
      }
      if (!loaded) {
        index = fresh();
        vectors.forEach((vector, i) => index.add(BigInt(i), vector));
        if (path) {
          const tmp = `${path}.${randomUUID()}`;
          try {
            index.save(tmp);
            writeFileSync(`${tmp}.sha256`, await checksum(tmp));
            renameSync(tmp, path);
            renameSync(`${tmp}.sha256`, `${path}.sha256`);
          } catch {
            // A read-only cache must not disable in-memory retrieval.
            rmSync(tmp, { force: true });
            rmSync(`${tmp}.sha256`, { force: true });
          }
        }
      }
      return (target, depth, context) => {
        const matches = index.search(target, Math.min(chunks.length, depth * CHUNK_OVERSAMPLING), 1);
        return mergeMatches(Array.from(matches.keys, (key, i) => ({
          ...chunks[Number(key)], score: 1 - matches.distances[i],
        })), depth, context);
      };
    } catch (error) {
      console.error(`HNSW unavailable; using exact cosine: ${String(error)}`);
    }
  }
  return (target, depth, context) => exactSearch(chunks, vectors, target, depth, context);
}

type Winner = { position: number; first: number; last: number; score: number };
const compare = (a: Winner, b: Winner) => a.score - b.score || b.position - a.position;

// The heap root is the weakest retained parent; earlier ties win.
function retain(heap: Winner[], item: Winner, limit: number) {
  if (heap.length < limit) {
    let i = heap.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compare(heap[parent], item) <= 0) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = item;
    return;
  }
  if (compare(item, heap[0]) <= 0) return;
  let i = 0;
  while (2 * i + 1 < limit) {
    let child = 2 * i + 1;
    if (child + 1 < limit && compare(heap[child + 1], heap[child]) < 0) child++;
    if (compare(heap[child], item) >= 0) break;
    heap[i] = heap[child];
    i = child;
  }
  heap[i] = item;
}

function exactSearch(chunks: Chunk[], vectors: Float32Array[], target: Float32Array, depth: number, context: number) {
  const heap: Winner[] = [];
  // buildIndex emits each parent's chunks consecutively, in source order.
  for (let i = 0; i < chunks.length;) {
    const end = i + chunks[i].spans.length;
    let first = 0;
    let best: Winner | undefined;
    for (; i < end; i++) {
      const score = cosineSimilarity(target, vectors[i]);
      const index = chunks[i].index;
      if (!(score >= SIMILARITY_THRESHOLD)) first = index + 1;
      else if (!best || score > best.score) best = { position: i, first, last: index, score };
      else if (first === best.first) best.last = index;
    }
    if (best) retain(heap, best, depth);
  }
  return heap.sort((a, b) => compare(b, a)).map(({ position, first, last, score }) =>
    passage(chunks[position], score, first, last, context));
}

async function buildIndex(rows: Parent[], encoder: Encoder, ephemeral: boolean, rebuild: boolean, slot?: SearchKind): Promise<Lookup> {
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
    // Similar lengths reduce padding in each inference batch. Preserve index order via keys.
    const order = chunks.map((chunk, i) => ({ i, tokens: chunk.spans[chunk.index].chunk_tokens }));
    if (encoder.batch) order.sort((a, b) => a.tokens - b.tokens);
    for (const { i } of order) {
      const key = keys[i];
      if (pending.has(key) || await cached(key)) continue;
      pending.set(key, chunks[i].snippet);
      if (!encoder.batch || pending.size >= BATCH_SIZE) await flush();
    }
    if (pending.size) await flush();
    return await createLookup(chunks, keys.map(key => unique.get(key)!), slot, rebuild);
  } finally {
    store?.close();
    await cache.close();
  }
}

// Claims typically append while new traces sort first. Only reuse an index
// when all previous parents still occur unchanged and in the same order.
function additions(previous: Snapshot, rows: Parent[]) {
  const delta = rows.length - previous.rows.length;
  if (delta <= 0 || delta > MAX_APPEND_PARENTS ||
      previous.pending.length + delta > MAX_APPEND_PARTS * MAX_APPEND_PARENTS) return;
  const added: Parent[] = [];
  let i = 0;
  for (const row of rows) {
    const old = previous.rows[i];
    if (old && old.id === row.id && old.type === row.type) {
      if (old.kind !== row.kind || old.at !== row.at || old.snippet !== row.snippet) return;
      i++;
    } else {
      added.push(row);
      if (added.length > delta) return;
    }
  }
  return added;
}

async function getIndex(db: BrainDb, kind: SearchKind, embed?: Embed, rebuild = false): Promise<Lookup | undefined> {
  const count = Number(process.env.BRAIN_TRACE_WINDOW ?? -1);
  if (!Number.isSafeInteger(count) || count < -1) throw new Error("invalid BRAIN_TRACE_WINDOW");
  const revision = vectorRevision(db, kind, count);
  const settings = `${count}:${JSON.stringify(chunkSettings())}`;
  // Never publish snapshots of uncommitted rows: rollback can reuse a revision number.
  const transactional = db.inTransaction;
  const indexes = (!transactional && snapshots.get(db)) || new Map<SearchKind, Snapshot>();
  if (rebuild) indexes.clear();
  const cached = embed ? undefined : indexes.get(kind);
  if (cached?.settings === settings && cached.revision === revision) return cached.lookup;
  const rows = db.transaction(() => readParents(db, kind, count))();
  if (!rows.length) {
    if (!embed) indexes.delete(kind);
    return undefined;
  }
  // Injected test encoders have no model tokenizer.
  if (embed) return buildIndex(rows, {
    encode: embed, count: text => text.match(/\S+/g)?.length ?? 0, capacity: Infinity,
  }, true, false);
  // Keep the old lookup immutable for in-flight queries. Compact after a bounded
  // number of appends, or immediately if any old parent changed or disappeared.
  const added = cached?.settings === settings ? additions(cached, rows) : undefined;
  const pending = added && cached ? [...cached.pending, ...added] : [];
  // Compact just the additions. The first part remains immutable until an
  // edit, removal, settings change or the pending parent limit forces a rebuild.
  const compact = added && cached && cached.parts.length > MAX_APPEND_PARTS;
  const batch = compact ? pending : added ?? rows;
  const slot = transactional || added || process.env.BRAIN_POSTGRES_URL ? undefined : kind;
  const part = (encoder ??= loadEncoder()).then(codec => buildIndex(batch, codec, false, rebuild, slot));
  const parts = added && cached ? [...(compact ? [cached.parts[0]] : cached.parts), part] : [part];
  const lookup = added ? Promise.all(parts).then((searches): Lookup =>
    (target, depth, context) => searches.flatMap(search => search(target, depth, context))
      .sort((a, b) => b.score - a.score).slice(0, depth)) : part;
  if (transactional) return lookup;
  indexes.set(kind, { revision, settings, lookup, rows, parts, pending });
  snapshots.set(db, indexes);
  try {
    return await lookup;
  } catch (error) {
    if (indexes.get(kind)?.lookup === lookup) indexes.delete(kind);
    throw error;
  }
}

export function vectorRevision(db: BrainDb, kind: SearchKind, count: number): string {
  const version = db.query("PRAGMA user_version").get() as { user_version: number };
  if (version.user_version < 9) {
    return JSON.stringify(db.query("SELECT data_version, total_changes() FROM pragma_data_version").get());
  }
  const rows = db.query("SELECT source, revision FROM vector_revision ORDER BY source").all() as
    { source: string; revision: number }[];
  return JSON.stringify(rows.filter(row =>
    row.source === "trace" ? kind !== "engram" && count !== 0 : kind !== "trace"));
}

export async function indexVectors(db: BrainDb): Promise<void> {
  if (process.env.BRAIN_VECTORS === "off") throw new Error("Vector retrieval is disabled");
  await getIndex(db, "all", undefined, true);
}

function passage(chunk: Chunk, score: number, first: number, last: number, context: number): MemoryHit {
  const { source, spans, index: _index, ...hit } = chunk;
  const start = spans[Math.max(0, first - context)].start;
  const end = spans[Math.min(spans.length - 1, last + context)].end;
  return { ...hit, score, snippet: source.slice(start, end) };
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
    const { index } = best;
    let first = index, last = index;
    while (indices.has(first - 1)) first--;
    while (indices.has(last + 1)) last++;
    return passage(best, best.score, first, last, context);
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
    return lookup(await encode(query), depth, context);
  } catch (error) {
    encoder = undefined;
    console.error(`Vector search unavailable; using full text: ${String(error)}`);
    return [];
  }
}
