# 11 — Capture and recovery status

This status supersedes any claims in earlier review records that phase 0 is lossless,
fully reconciled, or safe to rely on after deleting host sessions.

## What exists

The OpenCode importer copies selected user text, assistant text, tool output, and compaction
summaries into SQLite. It is a useful searchable projection, not a complete archival copy.
The original OpenCode database and the existing brain backups must be preserved.

## Known gaps before the durability claim

- Schema v3 archives raw rows in the six OpenCode session, message, and part tables,
  including tool inputs and attachment references. Schema v4 copies readable local
  attachment files up to 64 MiB without following symlinks in any path component; embedded
  data remains in raw rows. The default safe mode allows only explicitly supplied roots
  (`--allow-root PATH`, repeatable); with no roots it copies no local files. Neither the source
  location, session metadata, nor /tmp grants access. Blocked, missing, oversized, and unsupported
  files are reported. `--attachments none` blocks all local files; `--attachments all` explicitly
  permits files outside the allowlist but still rejects symlinks.
  Previously archived attachment bytes are not removed by changing this policy.
  Other host tables, including todo, project, worktree and instruction_* tables, are not
  archived. Text reconstruction can omit or misattribute content.
- Existing brain traces may contain truncated or incorrectly reconstructed content from
  earlier imports. No complete source-identity and content reconciliation has been performed.
- Shorter nonempty assistant replays retain the existing text and increment a replay conflict
  count. Equal-length or longer responses replace it; length is not proof of completeness,
  and semantic reconciliation remains unresolved. Raw source versions remain archived.
- BLOBs and integers outside JavaScript safe range are represented in raw JSON with $sqlite
  type tags; consumers must decode these tags. Malformed or missing keys can still abort capture.
- A successful database integrity check or equal row counts cannot prove content fidelity.
- A backup and restore of all acknowledged writes, including spool and curated vault
  recovery, has not been implemented or tested. Daily exports are not a restore mechanism.
- The current importer still runs directly against SQLite when the daemon is off. The daemon,
  crash-safe spool, and vault now exist; extraction, automatic capture, consolidation, and
  entity resolution do not.

## Work in progress

On a scratch source snapshot, all 35,824 rows in those six tables matched archived rows
field-for-field; a second import added zero raw versions. A scratch SQLite backup passed
`quick_check` and its raw-row digest matched the original. These checks do not cover
crash injection or the live database. A later scratch import found 164 unique attachment
URLs: 152 embedded data URLs, 6 readable local files, and 6 missing local files. Local files
are captured at import time, not necessarily as they were when the message was created.

The raw archive commits first, then attachments, then all source and trace projection writes
in one transaction. A failed projection rolls back the projection but can leave raw rows and
attachments ahead; retry is idempotent. Process-kill testing at every boundary remains open.
Dry-run opens the target read-only and supports v2 without migrating. Read-only opens permit older
schemas, although queries requiring missing tables or columns may fail. Writable opens
automatically create a SQLite backup next to an existing database before schema migration;
backup or migration failure aborts the open. New databases need no migration backup.

The importer now preserves user text whitespace, retains empty user turns, and no longer
clips assistant or tool text on new imports. A regression fixture exercises a legacy-only
source and large tool output. An incomplete replay with a missing answer retains the stored
answer and its matching hash. Read-only database opens no longer silently migrate data.

These changes do not repair existing traces automatically or resolve conflicts in source
formats. Local attachment bytes are preserved only when successfully read within the selected
policy and size limit. They must be validated on snapshots before any live
re-import. Restore verification must compare identities and content, not just counts.

## Live migration status (2026-12-08)

The live database migrated from v2 to v4, then v5, with verified pre-migration backups.
The final six-table reconciliation against a frozen live snapshot checked 36,553 current
rows: 0 missing, 0 mismatched. Raw rows are append-only versions, so `raw_record` held
36,565 rows while 36,553 were current; the gate is 0 missing and 0 mismatched, not equal
counts. Live held 12,337 traces (1,480 conversation, 10,762 tool, 75 system, 20 attachment)
at 2026-12-08 18:53 UTC, with a matching FTS row count and `quick_check` ok. Attachments:
152 embedded data URLs retained, 12 local files blocked by the empty safe allowlist, 0
stored, and no row references credentials or configuration paths.

## Stable source identity and incremental capture (schema v5)

Raw archive identity is now `(source_key, table_name, record_key, content_hash)` instead of
the absolute source path. The default key is `opencode`; `--source-id KEY` sets another
lowercase key. Importing the same logical source from a snapshot path and then from the live
path no longer duplicates the archive. `raw_attachment` uses `(source_key, uri, content_hash)`.

`sync_state(source_key, last_time, updated_at, sessions)` stores a per-source watermark taken
from the maximum `time_updated` of the scanned sessions. `brain import` still captures the whole
source and rescans all archived attachment references, which is what a later `--allow-root`
run needs in order to revisit previously blocked files. `brain ingest` selects only sessions
whose `time_updated` is strictly greater than the stored watermark, archives only their raw
rows, and projects only those sessions, so an idle run does no work. A full import or the first
ingest after migration seeds the watermark. If the watermark write is interrupted the next
ingest re-scans a superset, so the failure mode is duplicate scanning, not loss. A session that
changes without bumping `time_updated` would be missed; OpenCode updates that field after
message writes, so the projection stays current.

## Recovery drill A6 (2026-12-08)

A synthetic 400-session corpus (2,000 raw rows, 400 traces) imported in about 1.8 s. Seven
process kills from 50 ms to 1.7 s covered the raw transaction and the raw-committed /
pre-projection window. Every surviving database passed `quick_check`, `raw_record` was either
0 or 2,000 rows, `trace` was either 0 or 400, and FTS matched `trace`. Every retry converged
to 2,000 raw rows and 400 traces, and a second retry added zero raw versions and zero traces.

Restore drill: copies of the v4 and v2 backups were migrated to v5. Trace content digests
(`id`, text, timestamps, kind, content hash) were identical before and after migration. The
v4 copy retained 12,252 traces and 36,328 raw rows; the v2 copy retained 11,917 traces and
0 raw rows. Both passed `quick_check` and wrote an automatic pre-migration backup. The kill
window did not land exactly between the projection commit and the watermark write; that write
is ordered after the projection, and a missed watermark only causes the next ingest to rescan.

## Manual memory layer (schema v6)

Schema v6 adds the knowledge, identity, intent, and work-queue tables: `entity`,
`entity_alias`, `entity_mention`, `entity_link`, `entity_candidate`, `thread`, `engram`,
`engram_evidence`, `core_entry`, `core_link`, `thread_link`, `artifact`, `decision`,
`question`, `job`, `model_call`, `extraction_run`, `consolidation_run`, and
`retrieval_log`, plus `engram_fts`. The migration was verified on a copy of the v5 live
database and then applied live. Trace content digests matched the pre-migration backup
exactly, 12,363 traces and 12,363 FTS rows were retained, `quick_check` passed, and every new
table was empty. An incremental ingest after the migration added 56 traces without error.

The manual commands are deliberately small and explicit:

- `brain add <claim>` writes an engram and, unless `--evidence` supplies trace ids, creates a
  manual evidence trace whose `user_text` is the claim. That keeps every engram evidence-backed
  and makes the claim findable through `brain search`.
- `brain core add` writes a curated entry; `brain core` lists the active core.
- `brain thread new|list|show|set|link` opens, updates, and links intent. `depends_on` is
  directional; `thread show --depth N` and `brain brief --thread` traverse it.
- `brain decision add|list|reverse` stores a decision as an engram plus a `decision` row keyed
  by that engram (`decision.engram_id` is `NOT NULL UNIQUE`). Reversal retracts or supersedes
  the underlying engram rather than editing history.
- `brain brief` reports freshness, threads, active decisions, engrams, core, open questions,
  and recent conversation. Focused briefings include dependency threads and their engrams,
  labelled with the thread that pulled them in.
- `brain search` searches engrams and traces by default, with `--kind engram|trace` to narrow.
  Engram hits come from `engram_fts`; trace hits come from `trace_fts`.
- `brain read` resolves a trace, engram, decision, core entry, thread id, or thread slug and
  prints the full record. `brain context` renders a compact, character-budgeted briefing block
  for injection.

This slice is manual only. There is no extraction, automatic consolidation, entity
resolution, or OpenCode plugin yet. `engram.tier` does not exist; core membership is
`core_entry` plus `core_link`. Same-name identity ambiguity must still be asked, not guessed.
Automatic extraction must not create engrams without evidence or with unresolved pronouns.

## Vault-canonical curated layer (2026-12-08)

`brain init` now creates `~/.brain/vault` as a git repository with `core/`, `engrams/`,
`entities/`, `threads/`, `decisions/`, `traces/`, and `meta/`. The manual writes are
vault-first: `brain add`, `brain core add`, `brain thread new|set|link`, `brain decision
add|reverse`, and `core_link` updates write the markdown file, fsync it, rename it, fsync the
directory, and only then update `index.db`. A crash between the file and the index leaves the
vault ahead; `reindex` repairs the index. A crash before the rename acknowledges nothing.

Record layout:

- `threads/<slug>.md`
- `engrams/<YYYY>/<MM>/<id>.md`
- `decisions/<id>.md`
- `core/<section>/<id>.md` (one file per entry rather than one file per section)

Frontmatter is a narrow YAML subset: quoted strings, integers, floats, booleans, null, and
inline arrays of strings. The body carries the claim, statement, or core content. Thread
`links` are stored as `relation:target_kind:target_id`; core `links` as `kind:target`.
Engram `evidence` is a list of trace ids and a single `relation`; evidence `as_of` and span
offsets are treated as derived and are rebuilt without them.

`brain reindex` deletes and rebuilds `thread`, `thread_link`, `engram`, `engram_evidence`,
`decision`, `core_entry`, and `core_link` from the vault inside one transaction, then reports
counts. It never touches `trace`, `source`, `raw_record`, `sync_state`, or the run logs. It
refuses to erase a non-empty curated index when the vault has no curated records unless
`--force` is passed, and it refuses to rebuild when any evidence trace id is missing. FTS is
maintained by the existing engram triggers. `brain sync` commits the vault; `doctor` reports
whether the vault is clean.

`brain reindex --check` and `doctor` now compare the vault and the index without writing:
record presence in both directions, carried fields per record, thread/core links, engram
evidence, decision alternatives, and missing evidence traces. It exits nonzero on drift.
This is the drift canary for the curated layer: `reindex` repairs, `--check` proves the
repair. It does not compare derived fields such as link `as_of` or evidence span offsets.

Verified on a scratch brain: two threads, two engrams, one decision, one core entry, a thread
link, and a core link produced the expected markdown files; `reindex` reproduced every
curated row exactly and left trace and FTS untouched. Editing a thread title in the vault and
running `reindex` changed the index to match the file. An empty vault over indexed data was
refused, and a vault pointing at a deleted trace rolled back with no curated changes. The
live brain's vault was created and committed; its curated tables were empty, so the first
reindex was a no-op.

## Daemon and crash-safe spool (2026-12-08)

`braind` is a single-writer daemon on a Unix socket at `~/.brain/braind.sock` (mode 0600,
inside a 0700 home). `brain start` spawns it detached with logs in `~/.brain/logs/braind.log`,
`brain stop` asks it to shut down over the socket, and `brain status` prints pid, schema,
uptime, trace/FTS/pending counts, and spool results. A `braind.lock` file plus a liveness check
prevents a second daemon; a stale lock is replaced only when its pid is dead. A clean shutdown
finalizes the active spool file, so acknowledged writes are not replayed.

Capture order is: validate, append the record to the spool with `fsync`, apply it to SQLite,
then acknowledge with the trace id. A crash after the spool fsync and before the index write
leaves the record for replay on the next start; a crash before the spool fsync acknowledges
nothing. Replay is idempotent because trace ids are deterministic. A line that fails to apply
keeps its whole file for a later retry and is reported, rather than being dropped silently.
`/v1/capture`, `/v1/health`, `/v1/ingest`, and `/v1/shutdown` are the only routes. When the
daemon is running, `brain ingest opencode` forwards to it; when it is not, ingest opens the
database directly, so the CLI keeps working without the daemon.

Verified with a kill-9 drill: a capture was acknowledged and visible; the daemon was killed
with SIGKILL; a record written only to the spool replayed on restart; acknowledged and
spooled traces both survived with no duplicates; a clean stop left nothing to replay; and
every spool file ended as `.replayed` or `.done`. A 400-session ingest through the daemon
added 2,000 raw rows and 400 traces in about 2 s; a repeat added zero in 1 ms; a direct ingest
after stopping the daemon also added zero. The live brain started and stopped cleanly at
schema v6 with 12,419 traces.

## Extraction: deterministic rules and an LLM extractor (2026-12-08)

`brain extract --rules` runs deterministic, first-person patterns over conversation
`user_text` only: name, work, study, location, origin, explicit preferences, use, and
commitments. It writes self-contained claims with `User` as the subject, attaches the source
trace as evidence, uses `origin: rule`, and marks the trace `extraction = 'rule'`. Objects
that start with a pronoun or deictic (`it`, `this`, `that`, `they`, …) are rejected. It is
idempotent: the deterministic engram id dedupes a repeated claim and adds the new evidence.

`brain extract --llm` calls an OpenAI-compatible endpoint (`OPENAI_BASE_URL` and
`OPENAI_API_KEY`, or `BRAIN_EXTRACT_BASE_URL`/`BRAIN_EXTRACT_API_KEY`). The default model is
`deepseek-v4.1-flash:free`, with free fallbacks; `--model` overrides it. It batches traces
and asks for JSON facts with `claim`, `kind`, `subject`, `predicate`, `object`, `event_at`,
`confidence`, and `trace_id`. Hard gates drop a fact when the claim contains a pronoun or
deictic, the trace id is not in the batch, the confidence is below 0.6, the kind is unknown,
or the claim does not name the subject. The model is told to extract durable memory rather
than a transcript summary, to ignore acknowledgements and one-off instructions, and never to
attribute the assistant's words to the user. Each call is recorded in `model_call`; each run
in `extraction_run` with the model, prompt version, counts, and errors. A failed batch leaves
its traces pending so a later run retries it. `--dry-run` calls the model and reports samples
without writing.

Contradictions are only raised for functional identity predicates (`name`, `full_name`,
`lives_in`, `based_in`, `from`, `birthday`, `age`). Predicate aliases such as `name_is`,
`named`, and `full_name_is` are normalised before comparison, so model phrasing does not
hide a conflict. The new engram is written with `status = 'disputed'`,
the existing engram stays active, and an open `question` records both objects. Event and
achievement predicates are allowed to repeat, so several awards or jobs do not become false
contradictions. The LLM may also return ambiguity questions, which are stored as open
questions and surface in `brain brief`.

Verified on a scratch copy of 67 real sessions: the rule extractor found the name, home
location, and explicit preferences; the LLM extractor produced 10 high-quality facts from one
long cover-letter trace, including name, university, CGPA, graduation year, EPFL application,
and research interests. Pronoun, unknown-trace, low-confidence, and unknown-kind facts were
rejected. A long trace initially overflowed a 1,200-token response and failed JSON parsing;
raising the response cap to 2,500 tokens fixed it. Reindex after extraction reported zero
drift. Not implemented yet: LLM-proposed decisions and thread updates, entity resolution,
temporal validity for changed facts, and a review UI for low-confidence extractions.

## Question review (2026-12-08)

Open questions produced by extraction are reviewable from the CLI:

- `brain question list [--status open|answered|all] [--limit N] [--json]`
- `brain question answer <id|prefix> <text> [--promote] [--claim TEXT] [--json]`
- `brain question dismiss <id|prefix> [--reason TEXT] [--json]`

Answers are stored on the question row (`status = 'answered'`, `answer`, `answered_at`).
The command refuses to answer an already-answered question and refuses an empty answer.
`brain brief` continues to show the open-question count and the questions themselves.

`--promote` turns the answer into durable memory. For a contradiction question it loads
the two target engrams, matches the answer against their claims/objects, activates the
winner, and marks the other side `superseded` with `superseded_by` pointing at the winner.
If the answer is a third value, it creates a new evidence-backed engram and retires both
sides; the claim is derived from the target claim with the object replaced, unless
`--claim` overrides it. If the answer is "both"/"neither"/"unknown", promotion refuses
rather than guessing. The question is marked answered only after the engram writes, so a
crash leaves the question open and a rerun is idempotent. `dismiss` closes noise without
inventing a new belief.

## Promoting an engram into core (2026-12-08)

`brain core promote <engram-id|prefix> [--section S] [--label NAME] [--pinned] [--json]`
turns an active engram into a core entry and records a `core_link` of kind `evidence`
from the core entry to the source engram. The entry inherits the engram's claim, kind as
the default label, confidence, thread, and evidence count (`support_count`); `origin` is
`consolidated`. Promotion is idempotent: the deterministic core id means promoting the same
engram twice reports `exists` instead of duplicating it. Only active engrams can be
promoted; disputed, retracted, and superseded engrams are refused. The core file is written
to the vault first, then indexed, so `brain reindex --check` stays in sync.

This is the explicit step in the ladder `trace → engram → core`: a core entry is never
detached from the evidence that justified it. Automatic promotion of identity predicates
and demotion when an engram is retracted are still open.

## Dedupe consolidation (2026-12-08)

`brain consolidate [--dry-run] [--json]` merges active engrams whose claims are identical
after whitespace/case normalization but that were stored under different predicates. The
canonical engram is the highest-confidence, then oldest, then lowest-id one; the others are
marked `status = 'superseded'` with `superseded_by` pointing at the canonical row, and their
evidence links are copied onto the canonical row. Both vault files are rewritten before the
index so a crash leaves the vault ahead and `brain reindex` repairs it. Each applied run
records a `consolidation_run` row with input, proposal, applied, retired, and error counts.
`--dry-run` lists the groups and writes nothing.

Verified on scratch data: two identical claims with different predicates merged into one,
evidence from both traces ended on the canonical engram, drift stayed `in sync`, reindex
reproduced the merged state, and a second run found no groups. On the live corpus at the
time of writing there were 0 exact-claim groups, because the LLM varies its wording; fuzzy
merging and predicate canonicalization are intentionally not done without review.

## Scheduled ingest in the daemon (2026-12-08)

`brain start --ingest-every SECONDS` runs the OpenCode ingest on that interval inside the
single-writer daemon, so the memory stays fresh without a second process writing SQLite.
The interval can also be set with `BRAIN_INGEST_EVERY_SECONDS`; `0` (the default) disables
scheduling. The source defaults to `~/.local/share/opencode/opencode.db` and can be pointed
elsewhere with `BRAIN_SOURCE_DB` and `BRAIN_SOURCE_KEY`. Attachment capture uses the `safe`
policy with no allow-roots, matching the default CLI policy. Each run is incremental: the
`sync_state` watermark means a second run immediately after the first inserts nothing.

`brain status` reports the interval, the last run time, how many traces the last run added,
and the last error if a run failed. A failed run does not stop the daemon; the next interval
retries. Ingest is synchronous and can block the socket for the length of one import, which
is acceptable for the current corpus but is a known limitation for very large first imports.
A systemd user unit is still the recommended way to keep `braind` alive across logins.

## Reviewing and retracting engrams (2026-12-08)

`brain engram list [--status active|retracted|superseded|disputed|all] [--kind K]
[--origin rule|llm|stated] [--limit N]` lists engrams newest-first, defaulting to active.
`brain engram retract <id|prefix>` sets `status = 'retracted'`; `--by <replacement>` sets
`status = 'superseded'` and records `superseded_by`. `brain engram restore <id>` returns an
engram to `active` and clears `superseded_by`. Prefixes are accepted when they resolve to a
single engram.

Status changes are vault-first: the markdown file is rewritten before the index row, so a
crash leaves the vault ahead and `brain reindex` repairs it. Evidence links are preserved on
retraction; a retracted engram is never deleted. The drift canary treats status and
`superseded_by` as carried fields, so a hand-edit of either is detected. This is the
curation primitive the extraction review flow needs: low-confidence or wrong facts can be
rejected without rewriting history, and a later correction can supersede them.

## MCP server (2026-12-08)

`brain mcp` serves the Model Context Protocol over stdio (newline-delimited JSON-RPC
2.0) and exposes six tools:

- `memory_search` — full-text search over engrams and traces.
- `memory_context` — the session-start briefing, optionally focused on a thread.
- `memory_read` — one engram, trace, thread slug, or decision.
- `memory_thread` — threads with status, next action, and recent decisions.
- `memory_entity` — one entity by id, name, or alias, with aliases and linked engrams.
- `memory_add` — store a self-contained claim.

It also serves the `brain://briefing` resource (session-start briefing as markdown).
The server opens the index read-only for reads. `memory_add` goes through the running
daemon's `/v1/engram` route, keeping the single-writer invariant; when the daemon is not
running it falls back to the same direct vault-first write the CLI uses. The daemon route
writes the engram markdown before the index row, exactly like `brain add`.

Verified end-to-end with a JSON-RPC client: initialize returned `serverInfo.name = brain`,
`tools/list` returned the four tools, search returned the stored engram, `memory_add`
created a searchable engram, and an unknown tool returned `isError`. A second run with the
daemon up reported `(daemon)` and inserted exactly one row. MCP resources, prompts, and
transport beyond stdio are not implemented yet.

## Extraction backfill and updated_at repair (2026-12-08)

The full LLM backfill processed 1,044 traces in 235 batches: 1,203 facts, 1,185 new
engrams, 18 already known, 3 disputes, and 138 new questions. Fifteen model responses
failed JSON parsing; batches were split, single poison traces were retried, and all three
traces that still failed were later recovered by raising the response cap from 2,500 to
4,096 tokens and retrying once at 8,192 tokens when `finish_reason` was `length`. The final
state has zero pending and zero failed conversation traces.

Re-adding a known claim used to rewrite the vault row with a new `updated_at` without
updating the index row, which the drift canary correctly flagged. `addEngram` now updates
`updated_at` on the existing row, and a test asserts the vault and index stay aligned.
Running `reindex` once healed the 15 affected live rows from the vault.

`brain consolidate` then merged 11 exact-claim groups, retiring 14 engrams and moving 17
evidence links. After `sync`, `reindex --check` reported zero drift and `doctor` reported no
warnings.

`brain mcp-config` prints the OpenCode `mcp.servers.brain` entry with the absolute Bun and
CLI paths. `brain mcp-config --write` merges it into `$OPENCODE_CONFIG` (default
`~/.config/opencode/opencode.json`), keeps every other key, copies the previous file to a
timestamped `.bak`, is idempotent when the entry already matches, and refuses to replace a
different `brain` entry without `--force`. On 2026-12-09 the live config was wired with a
backup; the server was verified from that exact command and a live `memory_search` returned
PayProof engrams.

## Adopting existing engrams into a thread (2026-12-08)

Extraction creates engrams but no structure. `brain thread adopt <ref> <engram-id>...
| --query TEXT [--limit N]` attaches existing engrams to a thread without re-extracting
them. It accepts explicit ids/prefixes, or adopts the engram hits for a full-text query.
Already-attached engrams are reported as unchanged, so the command is idempotent. The
engram's `thread_id` is rewritten in the vault before the index, `updated_at` moves with
it, and `brain thread show` then lists the adopted engrams. `brain reindex --check` stays
in sync.

This is the manual bridge between phase 1 (threads) and phase 3 (extraction) until entity
resolution and automatic thread assignment exist. It lets a user turn a search like
"PayProof" into a real thread immediately.

## Rule-based core seeding (2026-12-09)

`brain core sync [--apply] [--min-confidence N]` proposes core entries from active,
high-confidence engrams whose predicate matches the identity predicates (name, location,
study, work, github, contact). It skips tasks/plans, claims without "User", negations, and
anything below the confidence floor, then groups exact normalized claims so a repeated
claim becomes one proposal with several evidence engrams. Without `--apply` it prints the
proposals and writes nothing. With `--apply` it creates/reuses `core_entry` rows and adds
an `evidence` link per supporting engram, vault-first; reruns are idempotent.

Deliberately excluded: `preferences/tools` was dropped from the rules because live claims
like "User is working with EasyEDA" are task chatter, not durable preferences. Core
membership stays reviewable: `brain core list`, `brain core retract`, and `brain core
restore` operate on the same entries. On the live brain the first pass created 45 core
entries from 45 identity engrams, and `reindex --check` stayed at zero drift.

Manual core entries can name the engrams that support them with
`brain core add ... --evidence <engram-id>...`; the links are written to the vault as
`evidence:<id>` and survive `brain reindex`. `core promote` already did this
implicitly.

`brain brief` now prints core before engrams and caps the core block at twice the `--limit`
so a seeded core cannot crowd out the rest of the briefing. It also drops engrams that are
already represented in core (same normalized claim or a `core_link` evidence target) and
engrams backing a decision, so each briefing line is a distinct belief. `--limit` now caps
the engram section itself; the query fetches four times that many before filtering.

## systemd user unit (2026-12-09)

`brain unit` prints a systemd user unit for `braind`:

```
[Service]
ExecStart=<bun> <repo>/cli/src/braind.ts
Environment="BRAIN_HOME=<brain home>"
Environment="BRAIN_INGEST_EVERY_SECONDS=<n>"   # only with --ingest-every
Restart=on-failure
```

`brain unit --install` writes it to `$XDG_CONFIG_HOME/systemd/user/brain.service`
(default `~/.config/systemd/user`) and refuses to replace an existing file without
`--force`. It does not call `systemctl`; the output prints the three commands to reload,
enable, and check the unit, so installing the service stays an explicit user action. The
unit is compatible with the on-demand CLI spawn: `brain start` sees the healthy daemon and
does nothing, and a clean `brain stop` is not restarted by `Restart=on-failure`.

## MCP wiring in the live OpenCode config (2026-12-09)

`~/.config/opencode/opencode.json` now contains `mcp.servers.brain` pointing at
`bun .../cli/src/main.ts mcp` with `BRAIN_HOME=/home/xpektra/.brain`. The previous config is
kept next to it as `opencode.json.bak-20261209-014918`. The handwritten insertion was
followed by the `--write` command above, which is the repeatable path: it merges instead of
rewriting the file, preserves `$schema`, `autoupdate`, providers, and the other MCP servers,
and it never touches the live config unless `--write` is passed. Restart OpenCode to load
the server.

## CLI adds follow the single writer (2026-12-09)

`brain add` now checks `/v1/health` first. If `braind` is up it POSTs the claim to
`/v1/engram` (adding `subjectId`, `origin`, `polarity`, and `status` to the route) and
reports `via: "daemon"` in JSON; if the daemon is down it writes vault-first directly and
reports `via: "direct"`. A daemon that is up but rejects the write fails loudly instead of
falling back, because a failed response after a successful write would double-write. Thread
refs are resolved with a read-only connection. The other curation commands still write
directly; SQLite WAL serialises them, and the daemon is idle between requests, so this is
the remaining step before the single-writer invariant is complete everywhere.

## Entities: identity, aliases, and reversible merges (2026-12-09)

The entity layer now has a manual surface:

- `brain entity add <name> [--type person|project|organisation|place|...] [--alias A]... [--summary S] [--new]`
- `brain entity list|show`
- `brain entity alias <ref> <alias>`
- `brain entity merge <source> <target>` and `unmerge`
- `brain entity link <ref> <engram-id> [--as subject|object]`
- `brain entity scan [ref]` — finds known names/aliases in conversation user text

Identity and aliases are vault-canonical: `entities/<type>/<id>.md` stores the canonical name,
normalized name, type, summary, status, `merged_into`, first-seen, and aliases. `reindex`
upserts those fields before engrams, rebuilds aliases, and removes an unreferenced entity
whose file disappeared (referenced entities are kept and reported as drift). Mention counters
and `entity_mention` rows are derived index state, not vault fields; reindex preserves them.

Merges move no rows. The loser becomes `status = 'merged'` with `merged_into = winner`, lookups
follow the chain, and `unmerge` clears the two fields. That makes "merge then unmerge restores
the exact original state" true by construction. `entity add` reuses one exact active
`type + name` match, refuses to guess between several, and `--new` creates a distinct entity
for the genuinely-two-Deborahs case. An alias that collides with another entity's name or
alias is refused.

`entity scan` matches the entity's canonical name and aliases with Unicode-aware word
boundaries, keeps the longest non-overlapping match, scans only conversation user text, and is
idempotent. It does not discover new entities from capitalised spans, does not resolve
pronouns, and does not auto-merge soft matches. Candidate generation, bank-time entity
creation, and `brain review` remain open phase-2 work.
