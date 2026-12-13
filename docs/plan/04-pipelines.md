# 04 — Pipelines

Five pipelines move data up the ladder: **bank**, **extract**, **consolidate**, **retrieve**,
**maintain**. Each has a different cost, failure mode, and trust level.

```
user turn ──▶ BANK ──▶ trace + mentions + rule engrams
                │
                ▼
           EXTRACT (LLM) ──▶ engrams + questions
                │
                ▼
         CONSOLIDATE (LLM, slow) ──▶ core entries, decisions, threads
                │
                ▼
            RETRIEVE (per turn / per session)
```

## 1. Bank — every user turn

Bank runs synchronously and must complete in a few milliseconds. It is the only pipeline
that is not allowed to fail.

**Steps**

1. **Write the trace row.** `user_text`, `started_at`, `session_id`, model, source.
   Append-only. A crash after this point loses the reply, never the question.
2. **Compute `content_hash`** and a **simhash** for near-duplicate detection.
   If an active trace in the same session has simhash distance ≤ 3, mark
   `kind: repeat` and skip extraction later (the duplicate still exists, it is just not
   re-distilled).
3. **Run deterministic rules** over the text, producing `origin: rule` engrams:
   | Rule | Output |
   |---|---|
   | ISO and natural dates ("Dec 20", "next Friday") | `event_at` + temporal question if ambiguous |
   | Times, timezones | `event_at` refinement |
   | URLs, emails, phone numbers, handles | entity or artifact mention |
   | Money, percentages, counts | object text on an engram |
   | Application codes, reference numbers, grant IDs | entity attribute |
   | Identity patterns ("my name is", "I am a", "I work at", "I study") | candidate core entry |
   | Corrections ("actually", "no,", "I meant", "correction") | `supersedes` edge to the prior engram |
   | Negations ("I don't", "not interested in", "never") | engram with `polarity: negative` |
4. **Extract entity mentions deterministically.**
   - Gazetteer: every `entity_alias.normalized` and `entity.normalized`.
   - Regex: emails, phones, URLs, `@handles`.
   - Capitalised spans: 2–4 token sequences not at sentence start, filtered by a stoplist.
   - Match quality: exact > alias > fuzzy (edit distance ≤ 1 on tokens ≥ 6 chars).
   - Write an `entity_mention` row with `method` and `confidence`.
   - Unknown spans above the creation threshold become entities of type `unknown`, queued
     for typing at extraction.
5. **Write the spool acknowledgement.** If the daemon is unavailable, the adapter writes
   the turn to `~/.brain/spool/<date>.jsonl` *before* attempting the socket, so capture
   never depends on the daemon being alive.
6. **Enqueue** `extract` for the trace.

**What bank never does:** call a model, resolve a pronoun, merge entities, or block on
consolidation.

## 2. Extract — turn pair to engrams

Runs asynchronously, batched, resumable.

**Input:** the trace, its preceding assistant reply (when present), the active thread
candidates, and a compact list of known entities that appear in the text.

**Prompt contract**

```
Return JSON:
{
  "facts": [{
    "claim": "self-contained sentence, no pronouns",
    "kind": "fact|event|preference|commitment|plan|obstacle|task|achievement|relationship",
    "subject": "entity name or null",
    "predicate": "worked_at|received|attended|applied_to|decided|prefers|...",
    "object": "entity name or literal",
    "event_at": "ISO date or null",
    "confidence": 0.0-1.0
  }],
  "thread_updates": [{ "thread": "slug or new", "signal": "progress|block|done|pivot",
                       "detail": "..." }],
  "decisions": [{ "statement": "...", "rationale": "...", "alternatives": [] }],
  "questions": [{ "type": "...", "priority": 1, "question": "...",
                  "options": [], "target": {...}, "blocking": false }]
}
```

**Validation before insert (hard gates)**

- `claim` must not contain unresolved pronouns or deictics (`he, she, it, they, this,
  that, the former, the latter, there`). If it does, it is rejected and re-queued once with
  a repair instruction; if it still fails, it becomes a `missing_fact` question.
- `claim` must be ≥ 12 characters and not a duplicate by normalized-text equality.
- `subject`/`object` names must resolve to an entity or be explicitly `null`; never invent.
- `confidence` < 0.4 is stored as `status: proposed` and stays out of core.

**Deduplication**

- Exact normalized claim → skip.
- FTS score above threshold against an existing engram with the same `subject_id` and
  `predicate` → **candidate reinforcement, not automatic**. The pair is compared on the
  normalized object and the extraction's confidence; if they differ in number, date, place
  or polarity, they are a contradiction, not a repeat. This matters because BM25 scores
  "received the AESS grant in 2024" and "received the AESS grant in 2025" as near-identical.
- Contradiction (same subject+predicate, incompatible object) → keep both, create a
  `contradiction` question, and mark **both** `status: disputed`. Neither is activated until
  the user answers. "Newer wins" is wrong for facts learned out of order, and it is exactly
  the case (a 2024 letter mentioned today) where recency lies.

**Provenance**

Every engram writes `engram_evidence(engram_id, trace_id, span_start, span_end, relation)`.
No evidence row, no engram.

**Run bookkeeping**

Each batch writes `extraction_run(id, started_at, finished_at, model, prompt_version,
traces_in, engrams_out, questions_out, errors)`. This is what makes "the extractor silently
stopped working" detectable.

**Rate limits**

The backfill is 1,457 conversations across 60 sessions. On free-tier models the binding
constraint is requests per minute, not money. The queue is therefore designed for multi-day
operation: fixed concurrency, exponential backoff, resumable by trace id, and a visible
backlog count.

**Upgrade seam**

The extractor is versioned (`prompt_version` + `model` on every `extraction_run` and every
engram). Re-extraction is therefore a queued job, not a migration: select traces by run,
reprocess with a better prompt or model, and supersede rather than overwrite. This is the
seam that lets v3 replace rule-based extraction with something better without losing the
history.

## 3. Consolidate — engrams to core

The slowest and most dangerous pipeline, because it writes the part the user is meant to
trust.

**Trigger** (proposal, see 09-review): manually at first; automatic once the drift canary
passes.

- ≥ 20 new engrams since the last run, **or** 24 h elapsed with ≥ 1 new engram.
- Debounced: only when the session has been idle ≥ 5 minutes.
- At most once per 24 h.
- Manual override: `brain core sync`.
- Backfill-derived engrams are **excluded** from automatic consolidation until the backlog
  is explicitly released (`brain core release-backfill`).

**Input:** new engrams, current core entries in the affected sections, open questions,
active threads, and the previous consolidation run's log.

**Output**

1. `core_proposals[]` — add / update / supersede, each with `evidence[]`.
2. `decision_proposals[]` — statements that look like choices, with rationale.
3. `thread_updates[]` — status, next action, staleness.
4. `retirement[]` — core entries with no recent confirming evidence.
5. `questions[]` — contradictions, missing facts, identity ambiguity.

**Application rules**

| Proposal | Applied automatically when | Otherwise |
|---|---|---|
| Additive core fact | confidence ≥ 0.8 and ≥ 1 direct quote | queued |
| Update wording, same meaning | new evidence within 90 days | queued |
| Supersede a core fact | explicit newer statement by the user | queued |
| Identity merge | never automatic | queued, always asks |
| Contradiction | never automatic | queued as a question |
| Retirement | `last_confirmed` older than 180 days and no active thread | queued |
| Decision | explicit "I decided / let's go with / we'll do" | queued |

**Write order (durability contract)**

Consolidation can be re-run, but an *acknowledged* core change must survive a crash. The
order is therefore fixed:

1. Write the markdown file to a temporary file in the same directory.
2. `fsync` the file, then `rename()` it over the target (atomic on POSIX), then `fsync` the
   directory.
3. Only then update `index.db` in a transaction, and only then report success.
4. `git commit` is batched and may lag. **The commit is not the durability boundary; the
   written file is.** Batching commits is fine; batching file writes is not.

If step 2 succeeds and step 3 fails, `reindex` repairs the index from the vault. If step 1 or
2 fails, nothing was acknowledged and the consolidation is recorded as failed. There is no
window in which the index says something the vault never received.

**Drift controls**

- Every core entry keeps `evidence[]` with `as_of`; evidence older than the entry's
  `last_confirmed` is weak evidence.
- A core entry that loses all evidence becomes `status: stale`, not deleted.
- The core has a **target budget of ~150 active rows** across sections. Consolidation must
  retire before it adds beyond the budget. "Comprehensive" means comprehensive *coverage of
  what matters*, not unbounded growth.
- `core/changelog.md` records every applied change with date, old value, new value, and
  evidence ids. Reverting a bad consolidation is a git revert plus `brain reindex`.
- Consolidation may never introduce a fact with no trace behind it. If the model "knows"
  something from general knowledge, it does not belong in core.

**Run bookkeeping:** `consolidation_run(id, started_at, finished_at, model, engrams_in,
proposals_out, applied_out, queued_out, errors)`.

## 4. Retrieve — what the model sees

Two modes.

### Session start (`mode: session_start`)

Budget target ~3,500 tokens, assembled in this order:

1. **Freshness line** — last trace banked, last consolidation, pending questions, degraded
   state. One line, always present, so staleness is visible in-context.
2. **Active threads** — top 3–5 by `last_touched_at × salience`, each ~40 tokens:
   title, status, next action, last touched.
3. **Completed dependencies** — completed threads that an active thread `depends_on`, one
   line each: "SIWES report — completed; the CV thread depends on it." This is what keeps
   finished work visible without flooding the briefing with every completed thread.
4. **Recent decisions** — the last 5 active decisions, one line each, with date.
5. **Core digest** — identity, current roles, constraints, goals. Section summaries, not
   the whole profile.
6. **People recently in play** — top 5 entities by mention recency, one line each.
7. **Open questions** — at most 3, with the one-line context that makes them answerable.

### Per turn (`mode: turn`)

Budget target ~2,000 tokens:

1. **Core block** — fixed, cached per session, refreshed when core changes.
2. **Entity cross-reference** — deterministic matching of the incoming text against the
   entity index. Up to 5 hits, ~50 tokens each. This is the Deborah mechanism.
3. **Engram search** — BM25 over `engram_fts`, boosted by:
   - entity overlap with the query (×1.5),
   - thread overlap with the active thread (×1.3),
   - **dependency overlap (×1.2)**: the active thread set is expanded one hop over
     `depends_on` and `parent_id`, depth capped at 2, including completed targets. The
     dependency edge is followed explicitly; without this, SIWES → CV only works when the
     words happen to match.
   - recency (×1.1 within 30 days),
   - `stability` when the human-memory model is enabled.
   Top 8–12, deduplicated by cluster, one line each.
4. **Related-entity hint** — for each entity hit, its 1-hop neighbours that also appear in
   the query or the current thread, if any.
5. **Traces** — never injected. Available only through `memory search --kind trace`.

The active thread is identified three ways, in order: an explicit thread instruction from
the user, an exact slug/title match in the message, and entity-plus-recency scoring against
open threads. If none is confident, no thread boost is applied rather than guessing.

### Ranking and redundancy

Near-duplicate engrams are the main ranking failure: "applying for Chevening" appears
hundreds of times across a year of sessions. Bank-time simhash clustering and a
one-representative-per-cluster rule at query time prevent top-K from being consumed by
repetition. The retrieval log records cluster ids so this can be measured, not assumed.

### Retrieval log

`retrieval_log(id, at, session_id, mode, query, returned_ids, tokens_injected, latency_ms,
degraded)` is written from day one. Without it, silent degradation can only be noticed by
the user, which is too late.

## 5. Maintain

| Job | Cadence | Behaviour |
|---|---|---|
| `reindex` | on demand / after vault edit | rebuild SQLite from vault; never deletes vault files |
| `doctor` | on demand / daily | health, freshness, queue depth, degraded counts, orphan evidence |
| `export` | daily | vault snapshot + optional encrypted bundle |
| `git commit` | daily + before destructive ops | one commit, message summarises the day's changes |
| `vacuum` | weekly | SQLite maintenance, FTS optimize |
| `dedupe` | weekly | merge exact duplicates, flag near-duplicates for review |
| `expire` | daily | questions past `expires_at`, tool traces past retention |

## 6. Backfill (phase 0)

Reads OpenCode's database **read-only** and reconstructs turn pairs.

**Source mapping**

| Source column | Target |
|---|---|
| `session_v2.id` | `source.external_id` |
| `session_v2.title` | `source.meta.title` |
| `session_message` where type = `user` | `trace.user_text` |
| following `assistant` rows | `trace.assistant_text` (concatenated, newest wins) |
| `session_message.time.created` | `started_at` |
| legacy `message` + `part` | same shape, `source.kind = import` |

**Rules**

- Open the database with `?mode=ro` and `busy_timeout`; never write to it, never checkpoint
  its WAL.
- Deterministic trace id = `sha1(source_id + ":" + external_message_id)`, so re-running is
  idempotent.
- Tool parts are stored as `kind: tool` traces with full output under a 4 MB safety cap;
  a clipped row carries `truncated = 1` and its original length, and is counted in `doctor`.
- Assistant text and user text are stored in full, under the same guard.
- Compaction summaries are `kind: system` traces, never merged into an assistant reply.
- Textless user turns are `kind: attachment` traces that keep their reply and tool calls.
- Emit a report: sessions, turns, textless, tools, system, orphans, malformed, conflicts,
  skipped, bytes, extraction backlog.

**Why phase 0:** it validates the schema against 524 MB of real, messy data before any UI
or plugin exists, and it makes the current session durable immediately.

## 7. Forget

Deletion is a first-class operation with three levels:

| Level | Effect |
|---|---|
| `retract` | `status: retracted`; excluded from retrieval; evidence kept |
| `forget` | removed from core and retrieval; trace kept, engram marked |
| `forget --hard` | physical delete of engram, mentions, evidence; trace retained unless `--with-traces` |

Forgetting an entity marks it `archived` and keeps a tombstone so it is not silently
recreated by the next extraction. `distinct_from` edges survive.

## 8. Reindex

`brain reindex` rebuilds `index.db` from `vault/` and from `trace`, table by table:

| Rebuilt from | Tables |
|---|---|
| `vault/` | `core_entry`, `core_link`, `thread`, `thread_link`, `decision`, `artifact`, `entity`, `entity_alias`, `engram` |
| `trace` (deterministic re-derivation) | `entity_mention`, `engram_evidence` span offsets, `trace_fts` |
| Never rebuilt | `trace`, `source`, `extraction_run`, `consolidation_run`, `retrieval_log`, `model_call` |

1. Parse frontmatter and bodies.
2. Rebuild core, threads, decisions, artifacts, entities, aliases.
3. Rebuild engrams and their evidence links; verify every evidence target exists.
4. Rebuild FTS from `trace`, then the derived mention index.
5. Verify counts and report drift.

**Trace is never reconstructed from the vault.** The daily markdown export is for reading,
grep and long-term portability; it is not a lossless restore format, because tool output and
assistant text are edited for readability. Deleting the trace table and running `reindex`
would delete the only copy of the thing the design calls durable. `reindex` refuses to
replace a non-empty `trace` table from the vault.
