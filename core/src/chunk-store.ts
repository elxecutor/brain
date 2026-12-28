import { Database } from "bun:sqlite";
import { join } from "node:path";
import { brainHome } from "./db.js";
import { digest } from "./ids.js";
import { chunkSettings, splitChunks, type CountTokens, type ChunkSpan } from "./chunks.js";

// Like vectors.db, this is a disposable index. Never put derived chunks in the vault.
export function chunkStore(model: string, count: CountTokens, ephemeral: boolean, rebuild: boolean) {
  const options = chunkSettings();
  const config = JSON.stringify(options);
  const db = new Database(ephemeral ? ":memory:" : join(brainHome(), "chunks.db"));
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS chunks (
      parent_id TEXT, chunk_index INTEGER, embedding_model TEXT, config TEXT, content_hash TEXT,
      start INTEGER, end INTEGER, chunk_tokens INTEGER,
      PRIMARY KEY(parent_id, chunk_index))`);
  const read = db.query(`SELECT start,end,chunk_tokens,embedding_model,config FROM chunks
    WHERE parent_id=? AND content_hash=? ORDER BY chunk_index`);
  const remove = db.query("DELETE FROM chunks WHERE parent_id=?");
  const insert = db.query("INSERT INTO chunks VALUES (?,?,?,?,?,?,?,?)");
  const replace = db.transaction((id: string, hash: string, spans: ChunkSpan[]) => {
    remove.run(id);
    spans.forEach((span, i) => insert.run(id, i, model, config, hash, span.start, span.end, span.chunk_tokens));
  });
  return {
    async spans(id: string, text: string, hasLegacyVector: (prefix: string) => Promise<boolean>): Promise<ChunkSpan[]> {
      const hash = digest(text);
      if (!rebuild) {
        const rows = read.all(id, hash) as (ChunkSpan & { embedding_model: string; config: string })[];
        if (rows.length) {
          if (rows[0].embedding_model !== model || rows[0].config !== config) {
            throw new Error("Vector settings changed; run bun run brain index-vectors");
          }
          return rows;
        }
        // v0.0.1 cached only the vector of each 800-character window.
        // Keep its original layout until an explicit index-vectors migration.
        if (!ephemeral && await hasLegacyVector(text.slice(0, 800))) {
          const legacy: ChunkSpan[] = [];
          for (let start = 0; start < text.length; start += 640) {
            const end = Math.min(start + 800, text.length);
            if (start && !await hasLegacyVector(text.slice(start, end))) break;
            legacy.push({ start, end, chunk_tokens: count(text.slice(start, end)) });
            if (end === text.length) break;
          }
          if (legacy.at(-1)?.end === text.length) {
            replace(id, hash, legacy);
            return legacy;
          }
        }
      }
      const spans = splitChunks(text, count, options);
      replace(id, hash, spans);
      return spans;
    },
    close: () => db.close(),
  };
}
