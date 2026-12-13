# 09 — Design review record (2026-12-06)

> A second and third review, after phase 0, are recorded in
> [10-review-2.md](10-review-2.md). They found three data-corruption defects in the importer
> and four plan contradictions that this review could not see.

An independent architecture review was commissioned before implementation. The reviewer
received the full design and was asked to attack it. This file records the findings, the
disposition of each, and what changed as a result. Nothing is silently dropped: rejected
findings are rejected with a reason.

Two reviews were attempted. The first (GPT-6 Luna) failed at the provider with a billing
error and produced nothing. The second (MiMo V2.6 Flash, free) completed and is the basis of
this record.

## Decisions on the recommendations (2026-12-07)

| Recommendation | Decision |
|---|---|
| F4 — hybrid storage | **Accepted.** SQLite is canonical for `trace`; the vault is canonical for the curated layer; traces get a daily markdown export. Chosen for size and write cost. |
| F14 — cut `depends_on` | **Rejected.** The SIWES → CV → LinkedIn chain is the motivating case. `depends_on` stays, alongside `parent_id` and `supersedes`. |
| F18 — manual consolidation | **Accepted.** `consolidation.auto` defaults to `false` and is switched on only after the drift canary (A3) passes. |

## Findings and dispositions

### F1 — "Hooks are an optimisation" is false for capture

**Finding:** retrieval can survive on MCP alone; capture cannot. Without a hook, "every turn
is banked" becomes "the model chooses to save", which is the gbrain failure mode.

**Disposition: accepted.** The plan now distinguishes two guarantees explicitly:

| Guarantee | Requires |
|---|---|
| Retrieval | MCP alone |
| Automatic capture | a host adapter |

The README principle is amended in spirit: hooks are optional for *reading*, required for
*automatic writing*. Verified by `doctor` freshness.

### F2 — Capture by tailing the host database

**Finding:** the adapter could read `opencode.db` read-only instead of, or alongside, hooks.
It survives hook-surface uncertainty, catches sessions the plugin was not loaded for, and
works retroactively.

**Disposition: accepted as a fallback, rejected as the primary path.** Tailing is stale by a
write interval, cannot see a turn before it is committed, and depends on a schema that is
explicitly "metadata, no foreign keys". It is documented in R1 and in the phase-4 fallback.

### F3 — Daemon must land in phase 1

**Finding:** shipping CLI, backfill and plugin against one SQLite file from three processes
for three phases re-creates the lock problem the daemon exists to remove.

**Disposition: accepted.** Phase 1 now includes `braind` spawn-on-demand, the systemd unit,
and the spool. The roadmap text was updated.

### F4 — Markdown-canonical is wrong for the high-volume tiers

**Finding:** 524 MB of trace as markdown plus per-write git commits produces thousands of
commits and requires a sync layer between two representations.

**Disposition: accepted in part, flagged for user decision.** The plan records a **hybrid**:
SQLite is the primary copy for trace (append-only, atomic), the vault is canonical for the
curated layer (core, threads, decisions, entities, engrams), and traces get a daily markdown
export. This changes locked decision #10, so it is not applied silently; it is open question
#1 in 08-risks, with the hybrid as the default.

### F5 — No temporal model

**Finding:** without `valid_from` / `valid_to` / `superseded_by`, the twin will assert
expired facts forever.

**Disposition: accepted; mostly already present.** `engram` already had the temporal columns
and supersession. Added to `core_entry`: `superseded_by`, `polarity`, `pinned`, `as_of` on
evidence. `decision` already had `supersedes` and `status`.

### F6 — Thread lifecycle needs an owner outside daily consolidation

**Finding:** a thread created and killed between consolidation runs is lost or stale.

**Disposition: accepted.** Threads are now created/updated by explicit commands
(`brain thread new|close|link`), by in-turn signals from extraction (`thread_updates`), and
by session start/end, not only by consolidation. Auto-dormant is time-based and deterministic.

### F7 — The fork's storage layer is a liability

**Finding:** the fork's value is the adapter plumbing, not its schema; carrying its schema
means merge conflicts and a rewrite anyway.

**Disposition: accepted.** The fork keeps the repository, the plugin plumbing, and the
license. Storage is rewritten: no shards, no FSRS decay, no `usearch` in the critical path,
no two-tier naming. `plugin/src/storage/*` is replaced, not extended.

### F8 — Missing `artifact`

**Finding:** `produced[]` has nothing real to point at; threads produce documents, not only
facts.

**Disposition: accepted.** Added `artifact` (id, kind, path, url, hash, thread_id, created_at)
and `produced` edges may target artifacts.

### F9 — Missing run logs and retrieval log

**Finding:** without `extraction_run`, `consolidation_run` and `retrieval_log`, silent
degradation can only be noticed by the user.

**Disposition: accepted.** All three are in schema v1 and are written from day one. The
acceptance test A3 depends on them.

### F10 — Evidence as typed joins, not arrays

**Finding:** evidence must carry type and `as_of`, not a JSON array of ids.

**Disposition: accepted.** `engram_evidence` and `core_link` are typed join tables; `as_of`
is recorded on the link.

### F11 — Core without retirement grows without bound

**Finding:** append-only consolidation kills the injection budget and compounds drift.

**Disposition: accepted.** Core has a target budget (~150 active rows) and a retirement step;
stale entries demote to engrams rather than being deleted. This is compatible with
"comprehensive": comprehensiveness is coverage, not unbounded length.

### F12 — Decision as an independent record will drift

**Finding:** a decision duplicates an engram and the two diverge.

**Disposition: accepted.** `decision.engram_id` is a unique foreign key: one fact, two views.
The decision table adds the fields a fact row cannot carry (alternatives, rationale,
reversibility).

### F13 — Thread `produced[]` pointing at engrams is usually wrong

**Finding:** threads produce artifacts.

**Disposition: accepted in part.** `produced` may target `artifact | engram | core`, because
some threads genuinely produce knowledge (a research thread), but artifacts are now the
preferred target.

### F14 — Cut `depends_on` from v1

**Finding:** cross-thread dependencies are mostly artificial for one user; prefer
`parent_id` and `supersedes`.

**Disposition: rejected.** The SIWES → CV → LinkedIn chain is the explicit motivating case:
a completed thread must remain an input to active ones. `depends_on` stays, `parent_id` and
`supersedes` are added alongside it, and depth is capped at 2.

### F15 — Replace the numeric auto-merge threshold

**Finding:** an LLM's 0.8 is uncalibrated; use deterministic evidence.

**Disposition: accepted as a tightening.** Auto-apply now requires *both* deterministic
evidence (exact alias, hard identifier, or an accepted candidate) *and* confidence ≥ 0.8.
Numeric-only proposals always queue. This is stricter than the original rule, not a reversal.

### F16 — Cut query-side NER

**Finding:** an LLM/NER call per message adds latency and failure modes; alias/FTS matching
does most of the work at 5k entities.

**Disposition: accepted in part.** The automatic cross-reference stays (it is the Deborah
requirement), but v1 uses **deterministic matching only**: gazetteer, aliases, regex, edit
distance. LLM-based NER is deferred and gated on `retrieval_log` evidence that deterministic
matching is insufficient.

### F17 — Cut multi-host transports

**Finding:** each host has its own capture semantics; value in month one is zero.

**Disposition: accepted.** v1 ships OpenCode + MCP + CLI. The protocol stays host-agnostic so
adapters are additive, but no other adapter is built.

### F18 — Automatic consolidation should default off

**Finding:** drift risk is high and the first run would digest the entire backfill.

**Disposition: accepted.** `consolidation.auto` defaults to `false`; the backfill is excluded
from automatic consolidation until explicitly released; manual `brain core sync` is the
phase-3 path. Revisit after A3 passes.

### F19 — Near-duplicate retrieval failure

**Finding:** repetition, not compute, is what fails first; BM25 returns ten near-duplicates
and wastes top-K.

**Disposition: accepted.** Simhash at bank time (`kind: repeat` suppression) and
one-representative-per-cluster at query time; duplicate rate is measured in A4.

### F20 — Restrict what the daemon is justified by

**Finding:** SQLite WAL already allows multi-process reads/one writer; the daemon's real
value is serialised LLM pipelines, one scheduler, and no long-lived DB holder. Multi-host is
speculative.

**Disposition: accepted.** The justification in 02 is written in those terms; the interface
stays host-agnostic without building transports for hosts nobody uses.

### F21 — Backfill extraction is a multi-day job

**Finding:** ~3,700 turn pairs on free-tier rate limits.

**Disposition: accepted.** Queued, resumable, visible, non-blocking; documented in 04 and R8.

### F22 — Spike the plugin on day 0

**Finding:** if V1 hooks do not load, everything downstream changes.

**Disposition: accepted.** The spike moves to phase 1, before the capture schema is frozen
for the plugin. The roadmap was updated.

## Summary of changes applied

| Area | Change |
|---|---|
| Principles | capture vs retrieval guarantee separated |
| Schema | `artifact`, `extraction_run`, `consolidation_run`, `retrieval_log`; temporal and polarity fields on core; `decision.engram_id`; `as_of` on evidence |
| Daemon | moved to phase 1; justification narrowed; spool is the primary write path |
| Storage | hybrid ownership proposed (SQLite for trace, vault for curated) |
| Consolidation | manual by default; backfill excluded; core budget + retirement |
| Threads | explicit lifecycle signals; `parent_id`, `supersedes`, `next_action`, `status_reason` |
| Merging | deterministic evidence required in addition to confidence |
| NER | deterministic only in v1 |
| Scope | OpenCode + MCP + CLI only; other adapters deferred |
| Testing | acceptance tests now include freshness, redundancy, and canary checks |

## Findings rejected, with reasons

| Finding | Reason |
|---|---|
| Cut `depends_on` | The SIWES → CV → LinkedIn chain is the core use case |
| Tail the host DB as the primary capture path | Stale by a write interval; violates "copy, never point" at the architecture level; kept as fallback |
| Drop the daemon entirely | Serialised LLM work and a single scheduler are worth the socket; the lock class of failure is real |
| Cut the question queue | The user explicitly asked for "ask me, don't guess" on identity |

## What the review did not change

- The three-tier ladder.
- Bank-time entity indexing.
- Trace as the durability layer, with no host foreign keys.
- The "completed threads remain evidence" rule.
- The decision to fork rather than merge gbrain.
- The local-first, encrypted-export-only sharing model.
