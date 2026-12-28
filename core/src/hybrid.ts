import { retrievalStore, loadFeedback, type Feedback } from "./retrieval-store.js";
import { join } from "node:path";
import { cosineSimilarity } from "../../plugin/src/text/cosine.js";
import { brainHome, type BrainDb } from "./db.js";
import { digest } from "./ids.js";
import { searchMemory, type MemoryHit, type SearchKind } from "./search.js";
import { resolveHits } from "./relations.js";
import { ftsMatchExpression } from "./trace.js";
import { rerank } from "./rerank.js";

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

type Row = Omit<MemoryHit, "score">;
type Lookup = (target: Float32Array, depth: number) => MemoryHit[];
const snapshots = new WeakMap<BrainDb, Map<string, Lookup>>();

async function build(rows: Row[], encode: Embed, ephemeral: boolean): Promise<Lookup> {
  const cache = await retrievalStore(ephemeral);
  try {
    const vectors: Float32Array[] = [];
    for (const row of rows) {
      const key = digest(model, "q8-mean-v1", row.snippet);
      const stored = await cache.get(key);
      let vector: Float32Array;
      if (stored && stored.byteLength > 0 && stored.byteLength % 4 === 0) {
        vector = new Float32Array(Uint8Array.from(stored).buffer);
      } else {
        vector = await encode(row.snippet);
        await cache.put(key, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
      }
      vectors.push(vector);
    }
    if (rows.length >= 64) {
      try {
        const { Index, MetricKind } = await import("usearch");
        const index = new Index(vectors[0].length, MetricKind.Cos);
        vectors.forEach((vector, i) => index.add(BigInt(i), vector));
        return (target, depth) => {
          const matches = index.search(target, Math.min(rows.length, depth), 1);
          return Array.from(matches.keys, (key, i) => ({
            ...rows[Number(key)], score: 1 - matches.distances[i],
          }));
        };
      } catch (error) {
        console.error(`HNSW unavailable; using exact cosine: ${String(error)}`);
      }
    }
    return target => rows.map((row, i) => ({ ...row, score: cosineSimilarity(target, vectors[i]) }))
      .sort((a, b) => b.score - a.score);
  } finally {
    await cache.close();
  }
}

async function semantic(db: BrainDb, query: string, kind: SearchKind, depth: number, embed?: Embed) {
  const count = Number(process.env.BRAIN_TRACE_WINDOW ?? -1);
  if (!Number.isSafeInteger(count) || count < -1) throw new Error("invalid BRAIN_TRACE_WINDOW");
  const revision = JSON.stringify(db.query("SELECT data_version, total_changes() FROM pragma_data_version").get());
  const key = `${revision}:${kind}:${count}`;
  const indexes = snapshots.get(db) ?? new Map<string, Lookup>();
  let lookup = embed ? undefined : indexes.get(key);
  if (!lookup) {
    const rows: Row[] = [];
    const append = (item: Row) => {
      for (let start = 0; start < item.snippet.length; start += 640) {
        rows.push({ ...item, snippet: item.snippet.slice(start, start + 800) });
        if (start + 800 >= item.snippet.length) break;
      }
    };
    if (kind !== "trace") {
      for (const row of db.query(`SELECT 'engram' AS type, id, kind, claim AS snippet, created_at AS at
        FROM engram WHERE status='active'`).iterate()) append(row as Row);
    }
    if (kind !== "engram" && count) {
      const traces = db.query(`SELECT 'trace' AS type, id, kind, started_at AS at,
        user_text || char(10) || coalesce(assistant_text,'') AS snippet
        FROM trace ORDER BY started_at DESC LIMIT ?`).iterate(count);
      for (const item of traces) append(item as Row);
    }
    if (!rows.length) return [];
    lookup = await build(rows, embed ?? await (encoder ??= loadEncoder()), !!embed);
    if (!embed) {
      for (const prior of indexes.keys()) if (!prior.startsWith(`${revision}:`)) indexes.delete(prior);
      indexes.set(key, lookup);
      snapshots.set(db, indexes);
    }
  }
  if (!depth) return [];
  const encode = embed ?? await (encoder ??= loadEncoder());
  const unique = new Map<string, MemoryHit>();
  for (const hit of lookup(await encode(query), depth * 4)) {
    if (hit.score >= 0.35 && !unique.has(hit.id)) unique.set(hit.id, hit);
    if (unique.size >= depth) break;
  }
  return [...unique.values()];
}

export async function indexVectors(db: BrainDb) {
  if (process.env.BRAIN_VECTORS === "off") throw new Error("Vector retrieval is disabled");
  await semantic(db, "", "all", 0);
}

const CANDIDATE_MULTIPLIER = 3;
const RRF_OFFSET = 60;
const FEEDBACK_HALF_LIFE_MS = 24 * 60 * 60 * 1000;
const USEFUL_BOOST = 0.25;
const IRRELEVANT_PENALTY = -0.5;

type Candidate = Omit<MemoryHit, "score">;

interface SearchOptions {
  kind?: SearchKind;
  limit?: number;
  embed?: Embed;
  feedback?: Feedback;
}

function textCandidates(db: BrainDb, query: string, kind: SearchKind, depth: number): Candidate[][] {
  let matches = searchMemory(db, query, { kind, limit: depth });
  if (!matches.length && /\s/.test(query.trim())) {
    matches = searchMemory(db, query, { kind, limit: depth, partial: true });
  }
  if (!["all", "trace", "engram"].includes(kind)) throw new Error("invalid search kind");
  if (kind === "trace") return [matches];

  const superseded = db.query(`SELECT 'engram' AS type, e.id, e.kind, e.claim AS snippet, e.created_at AS at
      FROM engram_fts JOIN engram e ON e.rowid=engram_fts.rowid
      WHERE engram_fts MATCH ? AND e.superseded_by IS NOT NULL
      ORDER BY rank LIMIT ?`).all(ftsMatchExpression(query), depth) as Candidate[];
  const aliases = db.query(`SELECT DISTINCT 'engram' AS type, e.id, e.kind, e.claim AS snippet, e.created_at AS at
      FROM entity n JOIN engram e ON n.id=e.subject_id OR n.id=e.object_id
      WHERE n.status='active' AND e.status='active' AND
      (lower(n.canonical_name)=lower(?) OR EXISTS (SELECT 1 FROM entity_alias a
      WHERE a.entity_id=n.id AND lower(a.alias)=lower(?))) ORDER BY at DESC LIMIT ?`)
    .all(query.trim(), query.trim(), depth) as Candidate[];
  return [matches, superseded, aliases];
}

function fuseRanks(lists: Candidate[][]): MemoryHit[] {
  const ranked = new Map<string, MemoryHit>();
  for (const list of lists) {
    list.forEach((hit, index) => {
      const rank = index + 1;
      const score = (ranked.get(hit.id)?.score ?? 0) + 1 / (RRF_OFFSET + rank);
      ranked.set(hit.id, { ...hit, score });
    });
  }
  return [...ranked.values()];
}

function applyFeedback(hits: MemoryHit[], feedback?: Feedback): MemoryHit[] {
  if (!feedback?.size) return hits;
  for (const hit of hits) {
    const vote = feedback.get(hit.id);
    if (!vote) continue;
    const age = Math.max(0, Date.now() - vote.at);
    const weight = vote.useful ? USEFUL_BOOST : IRRELEVANT_PENALTY;
    hit.score *= 1 + weight * Math.pow(0.5, age / FEEDBACK_HALF_LIFE_MS);
  }
  return hits.sort((a, b) => b.score - a.score);
}

export async function hybridSearch(db: BrainDb, query: string, options: SearchOptions = {}): Promise<MemoryHit[]> {
  const { kind = "all", limit = 10, embed } = options;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid search limit");
  if (!query.trim()) return [];
  const depth = limit * CANDIDATE_MULTIPLIER;
  const lists = textCandidates(db, query, kind, depth);
  if (embed || process.env.BRAIN_VECTORS !== "off") {
    try {
      lists.push(await semantic(db, query, kind, depth, embed));
    } catch (error) {
      encoder = undefined;
      console.error(`Vector search unavailable; using full text: ${String(error)}`);
    }
  }
  const resolved = resolveHits(db, fuseRanks(lists), kind === "trace");
  const ordered = embed ? resolved : await rerank(query, resolved);
  const feedback = options.feedback ?? (embed ? undefined : await loadFeedback().catch(() => undefined));
  return applyFeedback(ordered, feedback).slice(0, limit);
}
