# 07 — Roadmap

Sequencing rule: **a phase is done when its exit criteria pass on real data, not when the
code compiles.** Phases may overlap only where they do not touch the same write path.

## Phase 0 — Fork, backfill, durability

Deliverables:

- Fork under `Xpektra7` with `origin`/`upstream` remotes. **Done.**
- This plan. **Done.**
- Read-only importer for `~/.local/share/opencode/opencode.db`: `session_v2` +
  `session_message` + `session_part`, plus legacy `session`/`message`/`part`.
- Deterministic trace ids; idempotent re-runs.
- `brain stats` on the imported corpus.
- Lossless capture: full user text, full assistant text, full tool output (safety cap only,
  flagged). Compaction stored as `kind: system`, never as an assistant reply. Textless turns
  stored as `kind: attachment` with their reply preserved.

Exit criteria:

- All current sessions and the legacy sessions imported. **Done:** 60 sessions, 1,457
  conversations, 10,368 tool traces, 73 compactions, 19 textless turns, 11,917 traces,
  22.8 MB of text, 0 truncated.
- Running the importer twice produces identical counts. **Done.**
- Source database unmodified (checksum before/after). **Done.**
- This session's SIWES content is present and searchable by FTS. **Done.**
- Compaction summaries are absent from `assistant_text` and present as `kind: system`.
  **Verified.**

## Phase 1 — Core store, daemon, CLI

Deliverables:

- `braind` spawned on demand by the CLI, plus a systemd user unit.
- OpenCode hello-world spike: confirm 2.4.4 loads a V1-style plugin (`chat.message`) and a
  registered custom tool. This decides the capture path before the adapter is written.
- Full schema, applied as numbered transactional migrations (v2 is already live; phase 1
  adds the remaining tables). Opening a newer schema is refused.
- `brain init`, `start`, `stop`, `status`, `doctor`, `stats`, `add`, `search`, `read`.
- Vault skeleton + git repo + batched commits, with the durability contract from 06
  implemented (atomic replace, fsync, index second).
- FTS5 over trace and engram.
- Write-ahead spool with a documented replay protocol.
- One vertical slice before breadth: manual `thread` + `decision`, briefing, dependency
  retrieval, and a real captured turn from the plugin.

Status (2026-12-08): schema v6, the manual engram/thread/decision commands, engram FTS,
`brain brief` with dependency traversal, `brain search`/`read`/`context`, the vault-canonical
write path, `brain reindex`, `brain sync`, the single-writer `braind` daemon with a
crash-safe spool, `start`/`stop`/`status`, optional interval ingest inside the daemon, the `reindex --check` drift canary, rule/LLM
extraction (`brain extract --rules|--llm`), and a generated systemd user unit (`brain unit`)
are live and verified on scratch data. The
OpenCode plugin spike is still open and remains deferred until it can run in a sandbox.
Phase 2 entity creation, decisions/threads from extraction, automatic core demotion, and
fuzzy consolidation are still open. Manual
promotion is live via `brain core promote`; rule-based core seeding with negations excluded
is live via `brain core sync [--apply]`; exact-claim dedupe is live via `brain consolidate`;
the MCP server is live via `brain mcp`. Question review itself is live via
`brain question list|answer`, engram curation is live via `brain engram list|retract|restore`,
core curation via `brain core retract|restore`, and existing engrams can be adopted into a
thread with `brain thread adopt`.

Exit criteria:

- `brain add` → `brain search` round-trips in under 100 ms.
- Daemon kill -9 loses no captured turn (spool replay verified).
- `doctor` reports freshness and counts correctly on the imported corpus.
- `reindex` reconstructs the curated layer from the vault with zero drift.

**Why the daemon is here and not phase 4:** CLI, backfill and plugin must not write one
database from three processes for three phases. The lock problem gbrain suffered is not
worth re-learning.

## Phase 2 — Identity

Status (2026-12-09): the manual foundation is live — `entity` add/list/show/alias/merge/
unmerge/link/scan, plus soft-match `entity candidates`/`accept`/`reject` on the
`entity_candidate` queue. Identity and aliases live in the vault, mentions are derived,
merges are reversible and move no rows, and accepted merges carry the loser's aliases
into future scans. Automatic entity creation at bank time, capitalised-span discovery,
entity links beyond manual subject/object assignment,
and session-local binding are still open.

Deliverables:

- Entity creation at bank time, gazetteer + regex + capitalised-span matching.
- `entity_alias`, `entity_mention`, `entity_link`.
- `brain entity list|show|merge|unmerge|alias`.
- Candidate generation (soft matches) and the `entity_candidate` table. ✅ `entity candidates`
- `brain review` (CLI, batch). ✅ read-only aggregate of candidates, questions, and disputes
- Session-local binding.

Exit criteria:

- The Deborah scenario works: two traces weeks apart, second mention resolves to the same
  entity; `D. Fashidah` appears as a candidate, not an auto-merge.
- No pronoun produces a mention (test corpus of 50 pronoun-heavy turns).
- A merge followed by an unmerge restores the original state exactly.
- Entity lookup p95 < 5 ms at 5,000 entities.

## Phase 3 — Knowledge ladder

Deliverables:

- Rule-based engrams at bank time (dates, codes, identity patterns, corrections, negations).
- LLM extraction with the JSON contract, validation gates, dedupe, contradiction handling.
- `extraction_run` bookkeeping; retry/backoff; degraded counts.
- Consolidation with proposals, auto-apply rules, core budget, retirement, changelog.
- `brain extract`, `brain consolidate`, `brain core sync|diff`.

Exit criteria:

- Extraction precision spot-check ≥ 0.8 on 100 random turns.
- Zero engrams without evidence.
- Zero engrams containing unresolved pronouns.
- A contradiction produces a question, not a silent overwrite.
- Core stays within budget on a 7k-turn corpus.

## Phase 4 — Retrieval and adapters

Deliverables:

- Session-start briefing (freshness line, threads, decisions, core digest, people,
  questions).
- Per-turn context: core block, deterministic entity cross-reference (≤5 cards), engram
  search, related-entity hints.
- `retrieval_log`; budget enforcement; cluster de-duplication.
- MCP server. ✅ `memory_search`, `memory_context`, `memory_read`, `memory_thread`,
  `memory_entity`, `memory_add`, plus the `brain://briefing` resource;
  `memory_feedback` still open.
- OpenCode adapter: hello-world spike first, then `chat.message` capture,
  `session.idle` completion, `experimental.chat.system.transform` injection, `memory` tool.

Exit criteria:

- **Continuity test passes** (below).
- Briefing p95 < 2 s and within budget at 7k traces.
- No query returns > 30% near-duplicate rows.
- Plugin loads on OpenCode 2.4.4 (or the documented fallback is chosen).
- Killing the daemon mid-session loses nothing; the spool replays.

## Phase 5 — Export

Deliverables:

- `brain export` with `age`; `brain import`.
- Manifest with version, counts, checksums.
- `age` installation check with a clear error.

Exit criteria: export → wipe a scratch brain → import → identical counts and briefings.

## Phase 6 — gbrain archive (optional)

Deliverables: export/import path, `origin: imported` marking, gbrain removal from
`opencode.json`, `AGENTS.md` instruction block replaced.

Exit criteria: the two known gbrain facts are searchable in brain; gbrain no longer starts.

## Phase 7 — Feedback loop

Deliverables:

- `memory reinforce` / `memory wrong` (and `brain feedback`).
- Ranking weight adaptation per query type.
- Confirmed aliases feed the matcher; rejected pairs suppress future candidates.
- Pinning lowers a thread's dormancy threshold.

Exit criteria: after 100 feedback events, a replay of 50 past queries ranks the
user-confirmed answer first in ≥ 70% of cases.

## Phase 8 — Patterns and inferred traits

Deliverables:

- Activity patterns (time of day, cadence — e.g. "mostly active at night") and an interest
  graph from entity co-occurrence (e.g. "applies for grants repeatedly").
- Inferred traits with `origin: inferred`, minimum support 5, confidence, evidence.
- "Why do you think that?" view.
- Weekly cadence, separate from daily consolidation.

Exit criteria: every inferred trait cites ≥ 5 observations; deleting one removes it from
retrieval immediately; no inferred trait outranks a stated fact.

## Definition of v1

v1 is phases 0–4 plus phase 5. Explicitly out of v1:

- multi-host adapters beyond OpenCode + MCP;
- automatic entity merging;
- NER beyond deterministic matching;
- the React web UI;
- embeddings;
- behavioural pattern mining;
- automatic consolidation on a fresh backfill.

## Acceptance tests

### A1 — Continuity round-trip (the product claim)

Day 1, fresh session, model A: state a planted cluster — an application with a deadline, a
supervisor, and a decision to base the experience section on the SIWES report. Close.

Day 2, fresh session, **model B**, zero shared context: "Where am I on the things I told you
about?"

Pass requires: the thread with status and next action, the decision **with rationale**, the
supervisor as an entity, the deadline — each with an evidence reference, and **zero invented
facts**. Then a probe turn that contradicts the decision must raise a question, not silently
absorb it.

### A2 — Identity without guessing

Two traces weeks apart: Deborah Fashida in an AESS grant context; a webinar attendee list
containing "D. Fashidah". A later message containing the initial form surfaces the entity
card. No automatic merge. `brain review` offers the pair with evidence. Answering "different"
suppresses the pair permanently.

### A3 — Silent degradation

Run unattended for N days with one injected fault per run: extractor returns malformed JSON;
consolidation prompt truncated; daemon killed mid-day; FTS index dropped; spool fills.

Pass requires, **without reading logs**:

- `doctor` reports the freshness gap and spool backlog;
- a canary engram planted on day 1 still returns for its exact query (via
  `retrieval_log`);
- the briefing carries a freshness line;
- per-stage counts (trace → extracted → engram) stay within expected bounds; a drop to zero
  is an alert.

### A4 — Backfill idempotency and scale

Import the full host corpus twice; identical counts. Current corpus: 1,457 conversations
and 10,368 tool traces across 60 sessions. Report wall time, database size, p95 latency on a
50-query paraphrase set, and bank-to-retrievable freshness.

### A5 — Completion does not mean deletion

Close the SIWES thread. Ask "draft CV bullets from my internship." The SIWES experience
engrams must appear, cited, with dates and numbers, even though the thread is `completed`,
and they must be reachable **because the CV thread depends on it**, not only because the
words match. Two variants are required: the explicit request ("use my SIWES report") and the
implicit one ("draft CV bullets"), which must still traverse the dependency edge.

### A6 — Destructive recovery drill

On a scratch copy of the real corpus, capture one turn, then crash at each boundary: before
the spool `fsync`, after the spool but before the daemon, after the SQLite write but before
the vault replace, and after the vault replace but before the commit. For each:

- restore from a `VACUUM INTO` backup plus the spool;
- delete the host session;
- compare full content, ids, evidence links and the briefing — not counts.

Pass requires that no acknowledged write is missing, no duplicate trace appears, and the
briefing still names the active thread. Also test: textless and tool-only turns, repeated
identical text, compaction attribution, two people with the same name, and a changed
assistant reply forcing re-extraction.

## Sequencing notes

- The plugin spike is the **first task of phase 1**, before the capture schema is frozen for
  the adapter. If V1 hooks do not load, capture falls back in order to the V2
  `aiSDK.language` wrapper, then to a read-only tail of `opencode.db`; both are reported as
  degraded, and neither is a silent substitute. The spool and the backfill are why this is
  survivable rather than fatal.
- Free-tier rate limits make the backfill extraction a multi-day job. It is queued, resumable,
  and visible in `doctor`; it does not block phases 1–4.
