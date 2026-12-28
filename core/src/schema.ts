import type { Database } from "bun:sqlite";

export interface Migration {
  version: number;
  name: string;
  up: (db: Database) => void;
}

const V1 = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  host        TEXT NOT NULL,
  external_id TEXT,
  project     TEXT,
  started_at  INTEGER,
  imported_at INTEGER,
  meta        TEXT
);

CREATE TABLE IF NOT EXISTS trace (
  id             TEXT PRIMARY KEY,
  source_id      TEXT NOT NULL REFERENCES source(id),
  seq            INTEGER,
  external_id    TEXT,
  session_id     TEXT,
  role           TEXT NOT NULL DEFAULT 'user',
  user_text      TEXT NOT NULL,
  assistant_text TEXT,
  model_provider TEXT,
  model_id       TEXT,
  started_at     INTEGER NOT NULL,
  completed_at   INTEGER,
  content_hash   TEXT,
  kind           TEXT NOT NULL DEFAULT 'conversation',
  extraction     TEXT NOT NULL DEFAULT 'pending',
  UNIQUE(source_id, external_id)
);

CREATE INDEX IF NOT EXISTS trace_session ON trace(session_id, started_at);
CREATE INDEX IF NOT EXISTS trace_started ON trace(started_at);
CREATE INDEX IF NOT EXISTS trace_kind ON trace(kind);
CREATE INDEX IF NOT EXISTS trace_pending ON trace(extraction) WHERE extraction = 'pending';

CREATE VIRTUAL TABLE IF NOT EXISTS trace_fts USING fts5(
  user_text,
  assistant_text,
  content = 'trace',
  content_rowid = 'rowid',
  tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS trace_ai AFTER INSERT ON trace BEGIN
  INSERT INTO trace_fts(rowid, user_text, assistant_text)
  VALUES (new.rowid, new.user_text, new.assistant_text);
END;

CREATE TRIGGER IF NOT EXISTS trace_ad AFTER DELETE ON trace BEGIN
  INSERT INTO trace_fts(trace_fts, rowid, user_text, assistant_text)
  VALUES ('delete', old.rowid, old.user_text, old.assistant_text);
END;

CREATE TRIGGER IF NOT EXISTS trace_au AFTER UPDATE ON trace BEGIN
  INSERT INTO trace_fts(trace_fts, rowid, user_text, assistant_text)
  VALUES ('delete', old.rowid, old.user_text, old.assistant_text);
  INSERT INTO trace_fts(rowid, user_text, assistant_text)
  VALUES (new.rowid, new.user_text, new.assistant_text);
END;
`;

const V2 = `
ALTER TABLE trace ADD COLUMN assistant_chars INTEGER;
ALTER TABLE trace ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trace ADD COLUMN raw_meta TEXT;
CREATE INDEX IF NOT EXISTS trace_source ON trace(source_id, external_id);
`;

const V3 = `
CREATE TABLE raw_record (
  source_path TEXT NOT NULL,
  table_name TEXT NOT NULL,
  record_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  row_json TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  PRIMARY KEY (source_path, table_name, record_key, content_hash)
);
CREATE INDEX raw_record_lookup ON raw_record(source_path, table_name, record_key);
`;

const V4 = `
CREATE TABLE raw_attachment (
  source_path TEXT NOT NULL,
  uri TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content BLOB NOT NULL,
  captured_at INTEGER NOT NULL,
  PRIMARY KEY (source_path, uri, content_hash)
);
`;

const V5 = `
ALTER TABLE raw_record ADD COLUMN source_key TEXT NOT NULL DEFAULT 'opencode';
ALTER TABLE raw_attachment ADD COLUMN source_key TEXT NOT NULL DEFAULT 'opencode';
DELETE FROM raw_record WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM raw_record
   GROUP BY source_key, table_name, record_key, content_hash
);
DELETE FROM raw_attachment WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM raw_attachment
   GROUP BY source_key, uri, content_hash
);
CREATE UNIQUE INDEX IF NOT EXISTS raw_record_identity
  ON raw_record(source_key, table_name, record_key, content_hash);
CREATE UNIQUE INDEX IF NOT EXISTS raw_attachment_identity
  ON raw_attachment(source_key, uri, content_hash);
CREATE INDEX IF NOT EXISTS raw_record_source ON raw_record(source_key, table_name);
CREATE INDEX IF NOT EXISTS raw_record_capture ON raw_record(source_key, captured_at);
CREATE INDEX IF NOT EXISTS raw_attachment_source ON raw_attachment(source_key);
CREATE TABLE IF NOT EXISTS sync_state (
  source_key TEXT PRIMARY KEY,
  last_time  INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sessions   INTEGER NOT NULL DEFAULT 0
);
`;

const V6 = `
CREATE TABLE IF NOT EXISTS entity (
  id             TEXT PRIMARY KEY,
  type           TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  normalized     TEXT NOT NULL,
  summary        TEXT,
  status         TEXT NOT NULL DEFAULT 'active',
  merged_into    TEXT REFERENCES entity(id),
  first_seen     INTEGER,
  last_seen      INTEGER,
  mention_count  INTEGER NOT NULL DEFAULT 0,
  salience       REAL
);
CREATE INDEX IF NOT EXISTS entity_norm ON entity(normalized) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS entity_norm_kind ON entity(normalized, type) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS entity_alias (
  entity_id  TEXT NOT NULL REFERENCES entity(id),
  alias      TEXT NOT NULL,
  normalized TEXT NOT NULL,
  source     TEXT NOT NULL,
  confidence REAL,
  created_at INTEGER,
  PRIMARY KEY (entity_id, normalized)
);
CREATE INDEX IF NOT EXISTS entity_alias_norm ON entity_alias(normalized);

CREATE TABLE IF NOT EXISTS entity_mention (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id   TEXT NOT NULL REFERENCES entity(id),
  trace_id    TEXT REFERENCES trace(id),
  engram_id   TEXT REFERENCES engram(id),
  surface     TEXT NOT NULL,
  "start"     INTEGER,
  "end"       INTEGER,
  method      TEXT NOT NULL,
  confidence  REAL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS entity_mention_trace ON entity_mention(trace_id);
CREATE INDEX IF NOT EXISTS entity_mention_entity ON entity_mention(entity_id, created_at);

CREATE TABLE IF NOT EXISTS entity_link (
  left_id    TEXT NOT NULL REFERENCES entity(id),
  right_id   TEXT NOT NULL REFERENCES entity(id),
  kind       TEXT NOT NULL,
  source     TEXT NOT NULL,
  confidence REAL,
  created_at INTEGER,
  PRIMARY KEY (left_id, right_id, kind)
);

CREATE TABLE IF NOT EXISTS entity_candidate (
  id           TEXT PRIMARY KEY,
  left_id      TEXT NOT NULL,
  right_id     TEXT NOT NULL,
  score        REAL NOT NULL,
  reasons      TEXT NOT NULL,
  status       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  resolved_at  INTEGER,
  snooze_until INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS candidate_pair ON entity_candidate(left_id, right_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS thread (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  goal            TEXT,
  intent          TEXT,
  status          TEXT NOT NULL,
  status_reason   TEXT,
  next_action     TEXT,
  outcome         TEXT,
  parent_id       TEXT REFERENCES thread(id),
  supersedes_id   TEXT REFERENCES thread(id),
  salience        REAL,
  origin          TEXT NOT NULL,
  confirmed       INTEGER NOT NULL DEFAULT 0,
  opened_at       INTEGER NOT NULL,
  last_touched_at INTEGER NOT NULL,
  stale_at        INTEGER,
  closed_at       INTEGER
);
CREATE INDEX IF NOT EXISTS thread_status ON thread(status, last_touched_at);

CREATE TABLE IF NOT EXISTS engram (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL,
  claim             TEXT NOT NULL,
  subject_id        TEXT REFERENCES entity(id),
  predicate         TEXT,
  object_text       TEXT,
  object_id         TEXT REFERENCES entity(id),
  valid_from        INTEGER,
  valid_to          INTEGER,
  event_at          INTEGER,
  confidence        REAL NOT NULL,
  origin            TEXT NOT NULL,
  polarity          TEXT NOT NULL DEFAULT 'positive',
  status            TEXT NOT NULL,
  superseded_by     TEXT REFERENCES engram(id),
  thread_id         TEXT REFERENCES thread(id),
  extraction_run_id TEXT,
  salience          REAL,
  stability         REAL,
  last_accessed_at  INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS engram_status ON engram(status, created_at);
CREATE INDEX IF NOT EXISTS engram_subject ON engram(subject_id, status);
CREATE INDEX IF NOT EXISTS engram_thread ON engram(thread_id, status);
CREATE INDEX IF NOT EXISTS engram_event ON engram(event_at);

CREATE TABLE IF NOT EXISTS engram_evidence (
  engram_id  TEXT NOT NULL REFERENCES engram(id),
  trace_id   TEXT NOT NULL REFERENCES trace(id),
  span_start INTEGER,
  span_end   INTEGER,
  relation   TEXT NOT NULL,
  as_of      INTEGER,
  PRIMARY KEY (engram_id, trace_id, relation)
);
CREATE INDEX IF NOT EXISTS engram_evidence_trace ON engram_evidence(trace_id);

CREATE TABLE IF NOT EXISTS core_entry (
  id             TEXT PRIMARY KEY,
  section        TEXT NOT NULL,
  label          TEXT,
  content        TEXT NOT NULL,
  origin         TEXT NOT NULL,
  polarity       TEXT NOT NULL DEFAULT 'positive',
  confidence     REAL,
  status         TEXT NOT NULL,
  superseded_by  TEXT REFERENCES core_entry(id),
  pinned         INTEGER NOT NULL DEFAULT 0,
  first_seen     INTEGER,
  last_confirmed INTEGER,
  thread_id      TEXT,
  support_count  INTEGER
);
CREATE INDEX IF NOT EXISTS core_section ON core_entry(section, status);

CREATE TABLE IF NOT EXISTS core_link (
  core_id TEXT NOT NULL REFERENCES core_entry(id),
  kind    TEXT NOT NULL,
  target  TEXT NOT NULL,
  as_of   INTEGER,
  PRIMARY KEY (core_id, kind, target)
);

CREATE TABLE IF NOT EXISTS thread_link (
  thread_id   TEXT NOT NULL REFERENCES thread(id),
  relation    TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  created_at  INTEGER,
  PRIMARY KEY (thread_id, relation, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS thread_link_target ON thread_link(target_kind, target_id);

CREATE TABLE IF NOT EXISTS artifact (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT REFERENCES thread(id),
  kind       TEXT NOT NULL,
  title      TEXT,
  path       TEXT,
  url        TEXT,
  hash       TEXT,
  created_at INTEGER,
  meta       TEXT
);

CREATE TABLE IF NOT EXISTS decision (
  id               TEXT PRIMARY KEY,
  engram_id        TEXT NOT NULL UNIQUE REFERENCES engram(id),
  thread_id        TEXT REFERENCES thread(id),
  statement        TEXT NOT NULL,
  rationale        TEXT,
  alternatives     TEXT,
  status           TEXT NOT NULL,
  decided_at       INTEGER NOT NULL,
  reversible_until INTEGER,
  trace_id         TEXT REFERENCES trace(id),
  superseded_by    TEXT
);
CREATE INDEX IF NOT EXISTS decision_thread ON decision(thread_id, status);

CREATE TABLE IF NOT EXISTS question (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  priority     INTEGER NOT NULL,
  question     TEXT NOT NULL,
  header       TEXT,
  options      TEXT,
  multiple     INTEGER DEFAULT 0,
  target_kind  TEXT,
  target_left  TEXT,
  target_right TEXT,
  evidence     TEXT,
  status       TEXT NOT NULL,
  answer       TEXT,
  asked_at     INTEGER,
  answered_at  INTEGER,
  expires_at   INTEGER,
  snooze_until INTEGER,
  surface      TEXT,
  dedupe_key   TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS question_open ON question(status, priority);

CREATE TABLE IF NOT EXISTS job (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  target_id  TEXT,
  status     TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  run_after  INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS job_queue ON job(status, run_after);

CREATE TABLE IF NOT EXISTS model_call (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  purpose    TEXT NOT NULL,
  model      TEXT NOT NULL,
  status     TEXT NOT NULL,
  tokens_in  INTEGER,
  tokens_out INTEGER,
  latency_ms INTEGER,
  error      TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS extraction_run (
  id             TEXT PRIMARY KEY,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER,
  model          TEXT,
  prompt_version TEXT,
  traces_in      INTEGER,
  engrams_out    INTEGER,
  questions_out  INTEGER,
  errors         INTEGER,
  error_detail   TEXT
);

CREATE TABLE IF NOT EXISTS consolidation_run (
  id             TEXT PRIMARY KEY,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER,
  model          TEXT,
  engrams_in     INTEGER,
  proposals_out  INTEGER,
  applied_out    INTEGER,
  queued_out     INTEGER,
  retired_out    INTEGER,
  errors         INTEGER,
  error_detail   TEXT
);

CREATE TABLE IF NOT EXISTS retrieval_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  at              INTEGER NOT NULL,
  session_id      TEXT,
  mode            TEXT NOT NULL,
  query           TEXT,
  returned_ids    TEXT,
  tokens_injected INTEGER,
  latency_ms      INTEGER,
  degraded        INTEGER NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS engram_fts USING fts5(
  claim,
  content = 'engram',
  content_rowid = 'rowid',
  tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS engram_ai AFTER INSERT ON engram BEGIN
  INSERT INTO engram_fts(rowid, claim) VALUES (new.rowid, new.claim);
END;
CREATE TRIGGER IF NOT EXISTS engram_ad AFTER DELETE ON engram BEGIN
  INSERT INTO engram_fts(engram_fts, rowid, claim) VALUES ('delete', old.rowid, old.claim);
END;
CREATE TRIGGER IF NOT EXISTS engram_au AFTER UPDATE ON engram BEGIN
  INSERT INTO engram_fts(engram_fts, rowid, claim) VALUES ('delete', old.rowid, old.claim);
  INSERT INTO engram_fts(rowid, claim) VALUES (new.rowid, new.claim);
END;
`;

function trackVectorChanges(db: Database) {
  db.exec(`CREATE TABLE vector_revision (source TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    INSERT INTO vector_revision VALUES ('engram',0), ('trace',0)`);
  for (const [source, fields] of Object.entries({
    engram: ["id", "claim", "created_at", "kind", "status"],
    trace: ["id", "user_text", "assistant_text", "started_at", "kind"],
  })) {
    const changed = fields.map(field => `OLD.${field} IS NOT NEW.${field}`).join(" OR ");
    for (const event of ["INSERT", "DELETE", "UPDATE"]) {
      const condition = event === "UPDATE" ? `WHEN ${changed}` : "";
      db.exec(`CREATE TRIGGER vector_${source}_${event} AFTER ${event} ON ${source}
        ${condition} BEGIN
          UPDATE vector_revision SET revision=revision+1 WHERE source='${source}';
        END`);
    }
  }
}

export const migrations: Migration[] = [
  { version: 1, name: "trace and source", up: (db) => db.exec(V1) },
  { version: 2, name: "lossless trace columns", up: (db) => db.exec(V2) },
  { version: 3, name: "raw source record archive", up: (db) => db.exec(V3) },
  { version: 4, name: "raw attachment archive", up: (db) => db.exec(V4) },
  { version: 5, name: "stable source identity and sync state", up: (db) => db.exec(V5) },
  { version: 6, name: "knowledge identity intent and work queue", up: (db) => db.exec(V6) },
  {
    version: 7,
    name: "index active entity object references",
    up: db => db.exec(`CREATE INDEX engram_active_object ON engram(object_id)
      WHERE status='active' AND object_id IS NOT NULL`),
  },
  {
    version: 8,
    name: "index incoming memory graph edges",
    up: db => db.exec(`
      DROP INDEX engram_active_object;
      CREATE INDEX engram_object ON engram(object_id, status) WHERE object_id IS NOT NULL;
      CREATE INDEX engram_replacement ON engram(superseded_by) WHERE superseded_by IS NOT NULL;
      CREATE INDEX thread_link_reverse ON thread_link(target_id, thread_id, relation);
      CREATE INDEX core_link_reverse ON core_link(target, core_id);
      CREATE INDEX entity_link_reverse ON entity_link(right_id, left_id, kind);
    `),
  },
  { version: 9, name: "track vector source changes", up: trackVectorChanges },
];

export const SCHEMA_VERSION = migrations[migrations.length - 1].version;
