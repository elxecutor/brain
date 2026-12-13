import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { digest } from "../ids.js";

type Row = Record<string, unknown>;

const GROUPS = [
  {
    session: "session_v2",
    tables: [
      { name: "session_v2", key: ["id"], sessionKey: "id" },
      { name: "session_message", key: ["id"], sessionKey: "session_id" },
      { name: "session_part", key: ["message_id", "ordinal"], sessionKey: "session_id" },
    ],
  },
  {
    session: "session",
    tables: [
      { name: "session", key: ["id"], sessionKey: "id" },
      { name: "message", key: ["id"], sessionKey: "session_id" },
      { name: "part", key: ["id"], sessionKey: "session_id" },
    ],
  },
] as const;

export interface ArchiveScopes {
  session_v2?: string[];
  session?: string[];
}

export interface ArchiveOptions {
  sourceKey?: string;
  limit?: number;
  includeLegacy?: boolean;
  dryRun?: boolean;
  scopes?: ArchiveScopes;
}

const BATCH = 400;

function batches(ids: string[]): string[][] {
  const out: string[][] = [];
  for (let index = 0; index < ids.length; index += BATCH) out.push(ids.slice(index, index + BATCH));
  return out;
}

export function archiveRaw(
  source: Database,
  target: Database,
  sourcePath: string,
  options: ArchiveOptions = {},
): { seen: number; inserted: number; encoded: number } {
  const result = { seen: 0, inserted: 0, encoded: 0 };
  const path = resolve(sourcePath);
  const sourceKey = options.sourceKey ?? "opencode";
  const insert = options.dryRun ? null : target.prepare(
    `INSERT OR IGNORE INTO raw_record
     (source_path, source_key, table_name, record_key, content_hash, row_json, captured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const encode = (_key: string, value: unknown): unknown => {
    if (typeof value === "bigint") {
      if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(value);
      result.encoded += 1;
      return { $sqlite: "integer", value: value.toString() };
    }
    if (value instanceof Uint8Array) {
      result.encoded += 1;
      return { $sqlite: "blob", base64: Buffer.from(value).toString("base64") };
    }
    return value;
  };
  const exists = source.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const scan = (tableName: string, tableKey: readonly string[], sessionKey: string, ids?: string[]): void => {
    const groups = ids ? batches(ids) : [undefined];
    for (const batch of groups) {
      const where = batch ? ` WHERE "${sessionKey}" IN (${batch.map(() => "?").join(",")})` : "";
      const statement = source.prepare(`SELECT * FROM "${tableName}"${where}`).safeIntegers(true);
      for (const row of statement.iterate(...(batch ?? [])) as Iterable<Row>) {
        const keys = tableKey.map((key) => row[key]);
        if (keys.some((key) => key === null || key === undefined)) {
          throw new Error(`missing primary key in ${tableName}`);
        }
        const key = JSON.stringify(keys, encode);
        const json = JSON.stringify(row, encode);
        result.seen += 1;
        if (insert) {
          result.inserted += insert.run(path, sourceKey, tableName, key, digest(json), json, Date.now()).changes;
        }
      }
    }
  };
  const run = () => {
    for (const [index, group] of GROUPS.entries()) {
      if (index === 1 && options.includeLegacy === false) continue;
      if (!exists.get(group.session)) continue;
      let ids: string[] | undefined;
      if (options.scopes) {
        ids = options.scopes[group.session];
        if (!ids || ids.length === 0) continue;
      } else if (options.limit !== undefined) {
        ids = (source.prepare(`SELECT id FROM "${group.session}" ORDER BY time_created, id LIMIT ?`).all(options.limit) as Array<{ id: string }>).map((row) => row.id);
      }
      for (const table of group.tables) {
        if (!exists.get(table.name)) continue;
        scan(table.name, table.key, table.sessionKey, ids);
      }
    }
  };
  if (options.dryRun) run();
  else target.transaction(run)();
  return result;
}
