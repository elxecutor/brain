import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SCHEMA_VERSION, migrations } from "./schema.js";

export type BrainDb = Database;

export interface OpenOptions {
  readonly?: boolean;
}

export function brainHome(): string {
  return process.env.BRAIN_HOME ?? join(homedir(), ".brain");
}

export function dbPath(home = brainHome()): string {
  return join(home, "index.db");
}

function userVersion(db: BrainDb): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

export function migrate(db: BrainDb): void {
  const current = userVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `database schema v${current} is newer than this build (v${SCHEMA_VERSION}); refusing to open`,
    );
  }
  if (current === SCHEMA_VERSION) return;

  for (const migration of migrations) {
    if (migration.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(
        `migration ${migration.version} (${migration.name}) failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  db.prepare(
    "INSERT INTO schema_meta(key, value) VALUES('version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(SCHEMA_VERSION));
}

export function openBrain(home = brainHome(), opts: OpenOptions = {}): BrainDb {
  if (!opts.readonly) mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = dbPath(home);

  if (opts.readonly && !existsSync(file)) {
    throw new Error(`no database at ${file}; run "brain init" first`);
  }

  if (opts.readonly) {
    const db = new Database(file, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const version = userVersion(db);
      if (version > SCHEMA_VERSION) {
        throw new Error(
          `database schema v${version} is newer than this build (v${SCHEMA_VERSION}); refusing to open`,
        );
      }
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  const existed = existsSync(file);
  const db = new Database(file);
  try {
    const version = userVersion(db);
    if (existed && version < SCHEMA_VERSION) {
      backup(db, `${file}.v${version}-${Date.now()}.bak`);
    }
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function schemaVersion(db: BrainDb): string {
  return String(userVersion(db));
}

export function backup(db: BrainDb, target: string): void {
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
}
