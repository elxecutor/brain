import { SQL } from "bun";
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { brainHome } from "./db.js";
import { digest } from "./ids.js";

export type Feedback = Map<string, { useful: boolean; at: number }>;

export async function retrievalStore(ephemeral = false) {
  const url = ephemeral ? undefined : process.env.BRAIN_POSTGRES_URL;
  const scope = process.env.BRAIN_POSTGRES_NAMESPACE || digest(brainHome());
  if (url) {
    if (!/^postgres(ql)?:\/\//.test(url)) throw new Error("Expected a PostgreSQL URL");
    const sql = new SQL(url, { max: 1, connectionTimeout: 5 });
    try {
      await sql`CREATE TABLE IF NOT EXISTS brain_vectors (
        namespace text, key text, data bytea NOT NULL, PRIMARY KEY(namespace,key))`;
      await sql`CREATE TABLE IF NOT EXISTS brain_feedback (
        namespace text, id text, useful boolean NOT NULL, at bigint NOT NULL, PRIMARY KEY(namespace,id))`;
    } catch (error) {
      await sql.close();
      throw error;
    }
    return {
      async get(key: string): Promise<Uint8Array | undefined> {
        return (await sql`SELECT data FROM brain_vectors WHERE namespace=${scope} AND key=${key}`)[0]?.data;
      },
      async put(key: string, data: Uint8Array) {
        await sql`INSERT INTO brain_vectors VALUES (${scope},${key},${Buffer.from(data)})
          ON CONFLICT(namespace,key) DO UPDATE SET data=excluded.data`;
      },
      async vote(id: string, useful: boolean) {
        await sql`INSERT INTO brain_feedback VALUES (${scope},${id},${useful},${Date.now()})
          ON CONFLICT(namespace,id) DO UPDATE SET useful=excluded.useful, at=excluded.at`;
      },
      async votes() {
        return feedback(await sql`SELECT * FROM brain_feedback WHERE namespace=${scope} ORDER BY at DESC LIMIT 256`);
      },
      close: () => sql.close(),
    };
  }
  const db = new Database(ephemeral ? ":memory:" : join(brainHome(), "vectors.db"));
  const votesDb = new Database(ephemeral ? ":memory:" : join(brainHome(), "feedback.db"));
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, data BLOB NOT NULL)`);
  votesDb.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, useful INTEGER NOT NULL, at INTEGER NOT NULL)`);
  const get = db.query("SELECT data FROM vectors WHERE key=?");
  const put = db.query("INSERT OR REPLACE INTO vectors VALUES (?,?)");
  return {
    async get(key: string) {
      return (get.get(key) as {data: Uint8Array} | null)?.data;
    },
    async put(key: string, data: Uint8Array) { put.run(key, data); },
    async vote(id: string, useful: boolean) {
      votesDb.query("INSERT OR REPLACE INTO feedback VALUES (?,?,?)").run(id, Number(useful), Date.now());
    },
    async votes() {
      return feedback(votesDb.query("SELECT * FROM feedback ORDER BY at DESC LIMIT 256").all());
    },
    async close() { db.close(); votesDb.close(); },
  };
}

function feedback(rows: unknown[]): Feedback {
  return new Map(rows.map(row => {
    const { id, useful, at } = row as {id: string; useful: boolean | number; at: number};
    return [id, { useful: Boolean(useful), at: Number(at) }];
  }));
}

export async function recordFeedback(id: string, useful: boolean) {
  const store = await retrievalStore();
  try {
    await store.vote(id, useful);
  } finally {
    await store.close();
  }
}

export async function loadFeedback(): Promise<Feedback> {
  if (!process.env.BRAIN_POSTGRES_URL) {
    const path = join(brainHome(), "feedback.db");
    if (!existsSync(path)) return new Map();
    const db = new Database(path, { readonly: true });
    try {
      return feedback(db.query("SELECT * FROM feedback ORDER BY at DESC LIMIT 256").all());
    } finally {
      db.close();
    }
  }
  const store = await retrievalStore();
  try {
    return await store.votes();
  } finally {
    await store.close();
  }
}
