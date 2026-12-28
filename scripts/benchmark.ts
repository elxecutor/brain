import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { openBrain } from "../core/src/db.js";
import { hybridSearch } from "../core/src/hybrid.js";

type Query = [string, number[]];
type Group = { docs: string[]; queries: Query[] };
const [system, suite, directory] = process.argv.slice(2);
if (!["brain", "gbrain", "hybrid"].includes(system) ||
    !["long", "loco", "stress", "contradiction", "corrected"].includes(suite)) throw Error("unknown run");
const root = resolve(directory);
const home = mkdtempSync(join(root, "isolated-"));
process.env.HOME = process.env.BRAIN_HOME = home;
process.env.BRAIN_MODEL_CACHE = join(root, "models");
process.env.BRAIN_VECTORS = system === "hybrid" ? "on" : "off";
process.env.BRAIN_RERANK = "off";
delete process.env.BRAIN_POSTGRES_URL;
delete process.env.BRAIN_TRACE_WINDOW;
const start = performance.now();
const cpu = process.cpuUsage();
const count = Number(process.env.MAX_GROUPS || Infinity);
const skip = Number(process.env.SKIP_GROUPS || 0);
const disk = process.env.PGLITE_DISK === "1";
const slug = (i: number) => `notes/r${i}`;
const code = (i: number) => `asset${String(i).padStart(6, "0")}`;
async function* groups(): AsyncGenerator<Group> {
  if (suite === "stress") {
    const docs = Array.from({ length: 100000 }, (_, i) =>
      `${code(i)} belongs to team ${i % 100} in zone ${i % 17}`);
    const queries: Query[] = Array.from({ length: 200 }, (_, i) => {
      const id = (i * 7919 + 123) % docs.length;
      return [code(id), [id]];
    });
    yield { docs, queries };
  } else if (suite === "contradiction" || suite === "corrected") {
    const docs: string[] = [], queries: Query[] = [];
    for (let i = 0; i < 200; i++) {
      docs.push(`${code(i)} owner was team ${1000 + i}`, `${code(i)} owner is team ${2000 + i}`);
      queries.push([`${code(i)} owner`, [2 * i + 1]]);
    }
    yield { docs, queries };
  } else {
    const decoder = new TextDecoder();
    let tail = "";
    for await (const chunk of Bun.file(join(root, suite + ".jsonl")).stream()) {
      const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
      tail = lines.pop()!;
      for (const line of lines) yield JSON.parse(line);
    }
    tail += decoder.decode();
    if (tail) yield JSON.parse(tail);
  }
}

async function brain() {
  const db = openBrain(home);
  const add = db.query(`INSERT INTO engram (id,kind,claim,confidence,origin,status,created_at,updated_at)
    VALUES (?, 'fact', ?, 1, 'stated', 'active', ?, ?)`);
  const load = db.transaction((docs: string[]) => {
    db.run("DELETE FROM engram");
    docs.forEach((doc, i) => add.run(slug(i), doc, i, i));
    if (suite === "corrected") {
      const replace = db.query("UPDATE engram SET status='superseded', superseded_by=? WHERE id=?");
      for (let i = 0; i < docs.length; i += 2) replace.run(slug(i + 1), slug(i));
    }
  });
  return {
    load,
    async search(q: string) {
      const hits = await hybridSearch(db, q, { limit: 5, kind: "engram" });
      return hits.map(hit => hit.id);
    },
    close: async () => db.close(),
  };
}

async function gbrain() {
  const { PGLiteEngine } = await import(join(process.env.GBRAIN_SRC!, "core/pglite-engine.ts"));
  const db = new PGLiteEngine();
  await db.connect(disk ? { database_path: join(home, "store") } : {});
  await db.initSchema();
  return {
    async load(docs: string[]) {
      await db.executeRaw("TRUNCATE pages RESTART IDENTITY CASCADE");
      for (let offset = 0; offset < docs.length; offset += 500) {
        const rows = docs.slice(offset, offset + 500).map((doc, j) => ({ slug: slug(offset + j), doc }));
        await db.executeRaw(`WITH batch AS (
          INSERT INTO pages(slug,type,title,compiled_truth)
          SELECT slug,'note','',doc FROM jsonb_to_recordset($1::jsonb) AS r(slug text,doc text)
          RETURNING id,compiled_truth)
          INSERT INTO content_chunks(page_id,chunk_index,chunk_text)
          SELECT id,0,compiled_truth FROM batch`, [JSON.stringify(rows)]);
      }
      const batch = disk ? 500 : docs.length;
      for (let offset = 0; offset < docs.length; offset += batch) {
        await db.executeRaw(`UPDATE pages SET text_projection_revision=knowledge_revision,
          chunker_version=100 ${suite === "corrected" ? ", deleted_at=CASE WHEN id%2=1 THEN now() END" : ""}
          WHERE id > $1 AND id <= $2`, [offset, offset + batch]);
      }
      await db.executeRaw("ANALYZE content_chunks");
      await db.executeRaw("ANALYZE pages");
    },
    async search(q: string): Promise<string[]> {
      const hits = await db.searchKeyword(q, { limit: 5, orFallback: true });
      return hits.map((hit: {slug: string}) => hit.slug);
    },
    close: async () => db.disconnect(),
  };
}

const engine = system === "gbrain" ? await gbrain() : await brain();
const initMs = performance.now() - start;
let n = 0, docs = 0, all = 0, any = 0, top = 0, stale = 0, staleFirst = 0, loadMs = 0;
const latencies: number[] = [];
const detail: number[][] = [];
let position = 0;
try {
  for await (const group of groups()) {
    if (position++ < skip) continue;
    if (n >= count) break;
    const t = performance.now();
    await engine.load(group.docs);
    loadMs += performance.now() - t;
    docs += group.docs.length;
    for (const [q, gold] of group.queries) {
      const before = performance.now();
      const hits = await engine.search(q);
      latencies.push(performance.now() - before);
      const ranks = gold.map(i => hits.indexOf(slug(i)) + 1);
      detail.push(ranks);
      if (ranks.every(Boolean)) all++;
      if (ranks.some(Boolean)) any++;
      if (ranks.includes(1)) top++;
      if (suite === "contradiction" || suite === "corrected") {
        if (hits.includes(slug(gold[0] - 1))) stale++;
        if (hits[0] === slug(gold[0] - 1)) staleFirst++;
      }
    }
    n++;
  }
  const firstMs = latencies[0];
  latencies.sort((a,b) => a - b);
  const percentile = (p: number) => latencies[Math.ceil(p * latencies.length) - 1];
  const usage = process.cpuUsage(cpu);
  const stats = { system, suite, skip, disk, groups: n, docs, queries: detail.length, all, any, top, stale, staleFirst,
    initMs, loadMs, firstMs, p50: percentile(.5), p95: percentile(.95), wallMs: performance.now() - start,
    cpuMs: (usage.user + usage.system) / 1000, peakMiB: process.resourceUsage().maxRSS / 1024 };
  console.log(JSON.stringify(stats));
  const suffix = skip || Number.isFinite(count) ? `-${skip}-${n}` : "";
  await Bun.write(join(root, `${system}-${suite}${suffix}.json`), JSON.stringify({ stats, detail }));
} finally {
  await engine.close();
  rmSync(home, { recursive: true, force: true });
}
