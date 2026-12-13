# 03 — Data model

The model has four jobs: **provenance**, **knowledge**, **identity**, and **intent**. The
schema is organised around those, not around search.

## Invariants

1. **No host foreign keys.** No column may reference a row in an external database.
   `source.external_id` is an opaque string; nothing joins on it.
2. **Every engram has evidence.** At least one `engram_evidence` row pointing at a trace.
3. **Every core entry has evidence**, or `origin: inferred` with a support count.
4. **Deletion is soft.** `status` changes; physical delete only through `brain forget --hard`.
5. **Ids are immutable.** Merges create redirects (`entity.merged_into`), never rewrites.
6. **Merges are reversible.** Unmerge restores the prior alias and mention split.
7. **Reconstruction is table by table.** Dropping `index.db` and running `reindex`
   reproduces the curated tables from the vault and the derived tables from `trace`.
   It never reconstructs `trace` from the vault; trace is SQLite-canonical and the daily
   markdown export is readable, not a lossless restore input.

## Identifiers

| Prefix | Table | Generation |
|---|---|---|
| `src_` | source | random, stable per host session |
| `trc_` | trace | `sha1(source_id + ":" + external_id)` when a host id exists, else random |
| `eng_` | engram | random |
| `ent_` | entity | random |
| `thr_` | thread | random |
| `dec_` | decision | random |
| `qst_` | question | random |
| `job_` | job | random |
| `art_` | artifact | random |

Deterministic trace ids are what make backfill idempotent: re-importing a session cannot
duplicate a turn, because the primary key is derived from the host's own message id.

## Provenance

```sql
CREATE TABLE source (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,   -- opencode | claude_code | mcp | cli | import
  host          TEXT NOT NULL,   -- opencode | claude-code | cursor | manual
  external_id   TEXT,            -- host session id: metadata only
  project       TEXT,
  started_at    INTEGER,
  imported_at   INTEGER,
  meta          TEXT             -- JSON
);
```

```sql
CREATE TABLE trace (
  id             TEXT PRIMARY KEY,
  source_id      TEXT NOT NULL REFERENCES source(id),
  seq            INTEGER,        -- ordinal within source
  external_id    TEXT NOT NULL,  -- host message id; required, namespaced by kind
  session_id     TEXT,           -- denormalised, NOT a foreign key
  role           TEXT NOT NULL,  -- user
  user_text      TEXT NOT NULL,
  assistant_text TEXT,           -- filled at idle, stored in full
  model_provider TEXT,
  model_id       TEXT,
  started_at     INTEGER NOT NULL,
  completed_at   INTEGER,
  content_hash   TEXT,           -- for dedupe and diffing, not uniqueness
  kind           TEXT NOT NULL DEFAULT 'conversation', -- conversation | tool | system | attachment | imported
  extraction     TEXT NOT NULL DEFAULT 'pending',      -- pending | done | skipped | failed
  assistant_chars INTEGER,       -- original length before the safety cap
  truncated      INTEGER NOT NULL DEFAULT 0
);
```

`external_id` is required and namespaced by record kind (`msg_…`, `tool:<session>:<call>`,
`compaction:<msg>`), so a conversation, a tool call and a compaction can never collide
within one source. The code refuses an empty id rather than collapsing every id-less row
onto one primary key.

A trace is one **user turn**, not one message. The assistant reply is attached, because
extraction needs the question and the answer together to resolve "it", "that", "the host
country". Tool outputs may be stored as traces with `kind = 'tool'` for audit, but are
excluded from extraction by default.

Indexes: `(source_id, seq)`, `(session_id, started_at)`, `(started_at)`,
`(extraction)` where pending.

## Knowledge

```sql
CREATE TABLE engram (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL,  -- fact | event | preference | relationship |
                                    -- achievement | artifact | digest | note
  claim             TEXT NOT NULL,  -- self-contained sentence, no pronouns
  subject_id        TEXT REFERENCES entity(id),
  predicate         TEXT,           -- worked_at | received | attended | applied_to | ...
  object_text       TEXT,
  object_id         TEXT REFERENCES entity(id),
  valid_from        INTEGER,
  valid_to          INTEGER,
  event_at          INTEGER,        -- when it happened, not when it was said
  confidence        REAL NOT NULL,
  origin            TEXT NOT NULL,  -- stated | inferred | imported | rule
  polarity          TEXT NOT NULL DEFAULT 'positive', -- positive | negative
  status            TEXT NOT NULL,  -- active | proposed | disputed | superseded | retracted
  superseded_by     TEXT REFERENCES engram(id),
  thread_id         TEXT REFERENCES thread(id),
  extraction_run_id TEXT,
  salience          REAL,
  stability         REAL,
  last_accessed_at  INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
```

Rules:

- `claim` must stand alone. Writing "she got the grant" is forbidden; writing "Deborah
  Fashida received the AESS grant in 2024" is required.
- `origin: rule` marks deterministic extractions (a date, a URL) that did not need a model.
- Promotion to core creates a `core_entry` and the `core_link` rows that cite its evidence.
  Membership is *derived*: an engram is core when an active `core_entry` links to it. There
  is no promotion flag to fall out of sync, and retiring an entry returns its engrams to the
  retrieval pool automatically.
- One core entry may cite several engrams (a consolidated statement) or one. That is why a
  flag on `engram` was the wrong model: the relationship is many-to-many.

```sql
CREATE TABLE engram_evidence (
  engram_id  TEXT NOT NULL REFERENCES engram(id),
  trace_id   TEXT NOT NULL REFERENCES trace(id),
  span_start INTEGER,
  span_end   INTEGER,
  relation   TEXT NOT NULL,        -- supports | contradicts | source
  as_of      INTEGER,              -- when the evidence was observed
  PRIMARY KEY (engram_id, trace_id, relation)
);
```

```sql
CREATE TABLE core_entry (
  id              TEXT PRIMARY KEY,
  section         TEXT NOT NULL,   -- identity | roles | education | experience |
                                   -- grants | skills | projects | interests |
                                   -- values | constraints | goals | relationships |
                                   -- patterns | open_questions
  label           TEXT,
  content         TEXT NOT NULL,
  origin          TEXT NOT NULL,   -- stated | inferred | imported
  polarity        TEXT NOT NULL DEFAULT 'positive', -- negative space: "does not want X"
  confidence      REAL,
  status          TEXT NOT NULL,   -- active | proposed | retired | stale
  superseded_by   TEXT REFERENCES core_entry(id),
  pinned          INTEGER NOT NULL DEFAULT 0,
  first_seen      INTEGER,
  last_confirmed  INTEGER,
  thread_id       TEXT,
  support_count   INTEGER          -- for inferred entries
);
```

```sql
CREATE TABLE core_link (
  core_id  TEXT NOT NULL REFERENCES core_entry(id),
  kind     TEXT NOT NULL,          -- evidence | contradicts | supersedes | relates
  target   TEXT NOT NULL,          -- eng_... | trc_... | dec_... | core_...
  as_of    INTEGER,
  PRIMARY KEY (core_id, kind, target)
);
```

## Identity

```sql
CREATE TABLE entity (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,   -- person | org | project | place | credential |
                                   -- grant | event | artifact | topic
  canonical_name  TEXT NOT NULL,
  normalized      TEXT NOT NULL,   -- lowercase, diacritics stripped, punctuation removed
  summary         TEXT,
  status          TEXT NOT NULL,   -- active | merged | archived
  merged_into     TEXT REFERENCES entity(id),
  first_seen      INTEGER,
  last_seen       INTEGER,
  mention_count   INTEGER NOT NULL DEFAULT 0,
  salience        REAL
);
CREATE INDEX entity_norm ON entity(normalized) WHERE status = 'active';
CREATE INDEX entity_norm_kind ON entity(normalized, type) WHERE status = 'active';
```

Names are deliberately **not** unique. Two people called Deborah Fashidah coexist as two
entities with the same `normalized` value. When a mention matches more than one active
entity, it becomes an ambiguity: the mention is recorded against all candidates with
`resolution = 'ambiguous'` and one question is queued. Uniqueness would silently merge them
before the user ever had a chance to say otherwise.

The candidate queue therefore covers two cases, not one: *is this the same person?* and
*which of these people is this?*

```sql
CREATE TABLE entity_alias (
  entity_id  TEXT NOT NULL REFERENCES entity(id),
  alias      TEXT NOT NULL,
  normalized TEXT NOT NULL,
  source     TEXT NOT NULL,        -- user | exact | hard_id | session | import
  confidence REAL,
  created_at INTEGER,
  PRIMARY KEY (entity_id, normalized)
);
CREATE INDEX entity_alias_norm ON entity_alias(normalized);
```

```sql
CREATE TABLE entity_mention (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id  TEXT NOT NULL REFERENCES entity(id),
  trace_id   TEXT REFERENCES trace(id),
  engram_id  TEXT REFERENCES engram(id),
  surface    TEXT NOT NULL,        -- exactly what was written: "D. Fashidah"
  start      INTEGER,
  end        INTEGER,
  method     TEXT NOT NULL,        -- exact | alias | fuzzy | llm | user | session
  confidence REAL,
  created_at INTEGER NOT NULL
);
CREATE INDEX entity_mention_trace ON entity_mention(trace_id);
CREATE INDEX entity_mention_entity ON entity_mention(entity_id, created_at);
```

The mention row is written **at bank time**, before any extraction. This is the mechanism
that makes Deborah connect on the second mention rather than after a consolidation.

```sql
CREATE TABLE entity_link (
  left_id    TEXT NOT NULL REFERENCES entity(id),
  right_id   TEXT NOT NULL REFERENCES entity(id),
  kind       TEXT NOT NULL,        -- alias | distinct | related | member_of |
                                   -- works_at | attended | applied_to
  source     TEXT NOT NULL,        -- user | rule | llm
  confidence REAL,
  created_at INTEGER,
  PRIMARY KEY (left_id, right_id, kind)
);
```

```sql
CREATE TABLE entity_candidate (
  id          TEXT PRIMARY KEY,
  left_id     TEXT NOT NULL,
  right_id    TEXT NOT NULL,
  score       REAL NOT NULL,
  reasons     TEXT NOT NULL,       -- JSON: ["initials+surname", "edit distance 1"]
  status      TEXT NOT NULL,       -- pending | accepted | rejected | snoozed
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER,
  snooze_until INTEGER
);
CREATE UNIQUE INDEX candidate_pair ON entity_candidate(left_id, right_id) WHERE status = 'pending';
```

## Intent

```sql
CREATE TABLE thread (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,   -- siwes-1-report
  title           TEXT NOT NULL,
  goal            TEXT,
  intent          TEXT,                    -- why it exists; the part that decays
  status          TEXT NOT NULL,           -- active | blocked | dormant | completed | abandoned
  status_reason   TEXT,                    -- "blocked since Tuesday waiting on transcript"
  next_action     TEXT,
  outcome         TEXT,
  parent_id       TEXT REFERENCES thread(id),
  supersedes_id   TEXT REFERENCES thread(id),
  salience        REAL,
  origin          TEXT NOT NULL,           -- user | proposed
  confirmed       INTEGER NOT NULL DEFAULT 0,
  opened_at       INTEGER NOT NULL,
  last_touched_at INTEGER NOT NULL,
  stale_at        INTEGER,
  closed_at       INTEGER
);
```

```sql
CREATE TABLE thread_link (
  thread_id   TEXT NOT NULL REFERENCES thread(id),
  relation    TEXT NOT NULL,     -- produced | depends_on | about | supersedes
  target_kind TEXT NOT NULL,     -- engram | core | artifact | entity | thread
  target_id   TEXT NOT NULL,
  created_at  INTEGER,
  PRIMARY KEY (thread_id, relation, target_kind, target_id)
);
```

`produced` answers "what came out of this?"; `depends_on` answers "what does this consume?".
The second edge is what keeps a completed SIWES thread valuable to the CV thread.

```sql
CREATE TABLE artifact (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT REFERENCES thread(id),
  kind       TEXT NOT NULL,   -- document | site | design | export | link
  title      TEXT,
  path       TEXT,            -- local path, if any
  url        TEXT,
  hash       TEXT,            -- sha256 of the produced file, when it exists
  created_at INTEGER,
  meta       TEXT
);
```

```sql
CREATE TABLE decision (
  id          TEXT PRIMARY KEY,
  engram_id   TEXT NOT NULL UNIQUE REFERENCES engram(id),  -- one fact, two views
  thread_id   TEXT REFERENCES thread(id),
  statement   TEXT NOT NULL,      -- "Tracker schema stays flat until 20 applications"
  rationale   TEXT,
  alternatives TEXT,              -- JSON array
  status      TEXT NOT NULL,      -- active | reversed | superseded
  decided_at  INTEGER NOT NULL,
  reversible_until INTEGER,
  trace_id    TEXT REFERENCES trace(id),
  superseded_by TEXT
);
```

A decision is not an engram because it has different retrieval semantics: decisions are
injected at session start and are checked for violations, whereas engrams are searched.

## Questions

```sql
CREATE TABLE question (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,      -- disambiguation | alias | contradiction |
                                  -- missing_fact | temporal | durability | relationship
  priority    INTEGER NOT NULL,   -- 1 highest
  question    TEXT NOT NULL,
  header      TEXT,
  options     TEXT,               -- JSON array
  multiple    INTEGER DEFAULT 0,
  target_kind TEXT,
  target_left TEXT,
  target_right TEXT,
  evidence    TEXT,               -- JSON array of ids
  status      TEXT NOT NULL,      -- open | answered | rejected | expired | snoozed
  answer      TEXT,
  asked_at    INTEGER,
  answered_at INTEGER,
  expires_at  INTEGER,
  snooze_until INTEGER,
  surface     TEXT,               -- inline | review | mcp | cli
  dedupe_key  TEXT UNIQUE         -- sha1(type + sorted targets)
);
```

`dedupe_key` is the "never ask twice" mechanism, independent of status.

## Work queue

```sql
CREATE TABLE job (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,      -- extract | consolidate | link | index | export
  target_id   TEXT,
  status      TEXT NOT NULL,      -- queued | running | done | failed | dead
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  run_after   INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
```

```sql
CREATE TABLE model_call (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  purpose     TEXT NOT NULL,      -- extract | consolidate | question
  model       TEXT NOT NULL,
  status      TEXT NOT NULL,      -- ok | failed | degraded
  tokens_in   INTEGER,
  tokens_out  INTEGER,
  latency_ms  INTEGER,
  error       TEXT,
  created_at  INTEGER NOT NULL
);
```

`model_call` exists so that "why is my brain empty?" has an answer other than a log grep.

```sql
CREATE TABLE extraction_run (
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

CREATE TABLE consolidation_run (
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

CREATE TABLE retrieval_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  at              INTEGER NOT NULL,
  session_id      TEXT,
  mode            TEXT NOT NULL,   -- turn | session_start | tool
  query           TEXT,
  returned_ids    TEXT,            -- JSON array
  tokens_injected INTEGER,
  latency_ms      INTEGER,
  degraded        INTEGER NOT NULL DEFAULT 0
);
```

Without these three tables, silent degradation can only be noticed by the user. They are
schema v1, not instrumentation to add later.

## Search

```sql
CREATE VIRTUAL TABLE trace_fts USING fts5(
  user_text, assistant_text, content='trace', content_rowid='rowid', tokenize='unicode61'
);

CREATE VIRTUAL TABLE engram_fts USING fts5(
  claim, content='engram', content_rowid='rowid', tokenize='unicode61'
);
```

Kept in sync by triggers on insert/update/delete. BM25 ranking with column weights:
`user_text` 1.0, `assistant_text` 0.4, so the user's own words dominate.

No vector column in phase 0–2. When embeddings arrive, the table is
`engram_vector(engram_id, model, dim, vector BLOB)` with a rebuildable index — never a
column on `engram`, never a schema change that breaks `reindex`.

## Retention

| Data | Default |
|---|---|
| trace | keep forever; compression is a phase 8 concern |
| tool traces | 30 days |
| engram | keep; `status: retracted` instead of delete |
| core | keep; `status: retired` |
| entity | keep; `status: archived` |
| question | expire after 90 days unanswered |
| model_call | 90 days |
| job | 30 days after `done` |

## Migration from the current brain schema

The existing `memories` table has `tier ∈ {hippocampus, neocortex}` and no entity, thread,
or provenance model. The inherited upstream schema is not carried forward: `plugin/src/storage`
is replaced, not extended.

- `memories` rows import as `engram` with `origin: imported` and a synthetic trace so
  invariant 2 holds.
- `neocortex` rows also import as engrams; core membership is re-derived by consolidation,
  never by trusting the old tier name.
- `hippocampus` rows import as engrams with `kind: note`.

The live database already holds the phase-0 trace corpus, so this is a migration on real
data, not a hypothetical one. Before any structural migration, `brain backup --out` takes a
`VACUUM INTO` snapshot, and the migration test runs against a copy first.

## Schema versioning

`PRAGMA user_version` is the authoritative applied version; `schema_meta(key, value)` records
`vault_format` and `embedding_model` for humans. Migrations are:

- **Numbered and transactional.** Each migration runs inside `BEGIN IMMEDIATE`; a failure
  rolls back the schema and the version together.
- **Forward-only.** Opening a database whose version is newer than the build is refused, not
  silently downgraded.
- **Idempotent on the existing schema.** The phase-0 database (v1) upgrades to v2 in place:
  10,117 traces and their FTS rows survived the test, and the new columns were added without
  a rebuild.
- **Backed up first.** `brain backup` is part of the upgrade instruction, and a restore is
  tested, not assumed.
