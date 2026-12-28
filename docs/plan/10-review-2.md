# 10 — Second and third reviews (2026-12-07)

Two independent reviews were commissioned after phase 0 landed, both asked to attack the
design and the code. The first ran on Nemotron 3.5 Super (free); the second on GPT-6.1 Terra
Fast. A Terra (non-fast) attempt failed at the provider with an unfunded wallet, so Terra Fast
is the paid review of record.

Both reviewers read the ten plan files, `core/`, `cli/`, and the phase-0 implementation.
Neither was given a summary in place of the repository. Their findings overlapped on the
three most serious defects, which is the useful signal: two different families found the same
data corruption independently.

## What the code got wrong

Every claim below was checked against the real host database before it was accepted.

| # | Defect | Evidence | Repair |
|---|---|---|---|
| D1 | Compaction summaries were appended to the current turn's `assistant_text` | 77 compaction rows, 4–8 KB each; leakage query returned 0 only after the fix | Compactions are `kind: system` traces with `external_id: compaction:<msg>`, excluded from extraction |
| D2 | Legacy tool calls collapsed to one per message | Legacy parts have no `data.id`/`data.name`; 5,183 tool parts, 1,084 messages with more than one; fallback id was `<msg>:undefined` | Stable id from `callID`, then part primary key; name from `tool`; conflicts counted |
| D3 | Textless user turns returned before their tools and reply were written | 27 legacy user messages with no text part | `kind: attachment` trace keeps the reply and tool calls; placeholder text is explicit |
| D4 | Content was truncated at 32 KB (assistant) and 4 KB (tool) | Measured: full assistant text is 1.2 MB, full tool output 13 MB for the whole corpus | Caps raised to 8 MB / 4 MB as a guard only; `assistant_chars` and `truncated` recorded; 0 clipped |
| D5 | Replay could overwrite completed content with null | Upsert always replaced `assistant_text` | `COALESCE`-style monotonic update; a changed content hash requeues extraction |
| D6 | `external_id` could be null and collapse ids | No current row is null, but the live capture path would hit it | Required in code, with an id-collision guard; DB-level `NOT NULL` is a phase-1 migration |
| D7 | No migration runner; version hardcoded to `1` | `schema_meta` said v1 while the schema was a subset | Numbered transactional migrations on `PRAGMA user_version`; newer schemas refused; v1→v2 verified on 10,117 real traces |
| D8 | Read commands opened the database read-write | `PRAGMA journal_mode = WAL` ran on every open | Read-only connections; a read command upgrades a stale schema once, then reopens read-only |
| D9 | Search treated the query as one quoted phrase; snippets always used the user column | `siwes report` returned nothing before the fix | Per-term quoted AND; snippet falls back to the assistant column |
| D10 | Import had no source snapshot and no deterministic tie-breaker | — | One read `BEGIN`, ordering by `(time_created, seq, id)`, malformed rows counted |

Re-import after the repairs: 60 sessions, 1,457 conversations, 10,368 tool traces, 73 system
traces, 19 textless turns, 0 malformed, 0 conflicts, 0 truncated, 11,917 traces. The
assistant-only term `CGPA` now matches; `compaction` text appears only under `kind: system`.

## Plan contradictions and dispositions

| Finding | Disposition |
|---|---|
| `engram.tier` and `core_entry` both represent core membership (`03`) | **Accepted.** `tier` is removed. Membership is derived from `core_entry` + `core_link`, which is many-to-many and cannot disagree with itself. |
| Vault-canonical but SQLite written first, with batched commits (`04`, `06`) | **Accepted.** Vault-first, atomic replace + fsync, index second; the commit is not the durability boundary. |
| "The vault is sufficient" vs trace being SQLite-canonical (`03`, `06`, `04`) | **Accepted.** Reconstruction is defined table by table; `reindex` refuses to rebuild trace from the export. |
| `depends_on` is stored but never traversed (`04`, `05`) | **Accepted.** One-hop expansion, depth 2, including completed targets, ×1.2 boost; A5 now requires the implicit variant. |
| Completed threads vanish from the briefing (`01` vs `04`) | **Accepted.** The briefing lists completed threads that an active thread depends on. |
| Identical full names are globally unique, which silently conflates people (`03`, `05`) | **Accepted.** Uniqueness removed; same-name entities coexist; mentions become `resolution: ambiguous` and one question is asked. |
| Both reviews: spool ordering was stated two ways | **Accepted.** Spool first, fsync, then socket; replay idempotent; partial lines discarded and reported. |
| Stale-socket recovery could create a second writer (`02`) | **Accepted.** Only the lock holder may remove a socket; a non-holder waits and reports. |
| Hook fallback disagreed between `02` and `07` | **Accepted.** One order: V1 hooks, then `aiSDK.language`, then DB tail; each degradation is reported. |
| Closing a thread promoted facts to core while consolidation is manual (`05`) | **Accepted.** Closure writes the digest engram and *proposes*; core waits for `brain core sync`. |
| An unconfirmed contradiction activated the newer claim (`04`) | **Accepted.** Both sides stay `disputed` until answered. Recency is not truth. |
| `decision.engram_id` described as nullable (`03`) | **Accepted.** `NOT NULL UNIQUE`; one fact, two views. |
| FTS near-match reinforcement could merge distinct claims (`04`) | **Accepted.** Near-match is a candidate comparison on object and confidence, never automatic reinforcement. |
| Truncation means the import is not a faithful copy | **Accepted and measured.** Nothing is truncated on the real corpus; the cap exists only as a guard and is counted. |

## Findings rejected

| Finding | Reason |
|---|---|
| Defer the daemon until a writer exists | The order is right, not the existence: the plugin spike and the first live writer land in phase 1, and the daemon must exist before them. Terra Fast's own recommendation keeps a minimal daemon in the same slice. |
| Treat the daily markdown export as a restore format | It is deliberately readable, not lossless. Making it lossless would recreate the 524 MB markdown problem the trace decision removed. |
| Narrow the durability claim instead of storing full content | Measurement made the trade unnecessary: full content for the entire corpus is 23 MB. |

## What the reviews did not change

- Fork, three tiers, bank-time entity indexing, trace as the durability layer.
- SQLite-canonical trace, manual consolidation, deterministic merge gates.
- No pronoun resolution.
- `depends_on` stays, now with a traversal rule rather than a promise.

## Verified, not assumed

| Claim | Check |
|---|---|
| Idempotent import | Second run: 0 new conversations, 0 new system traces |
| Migration safety | v1 database copied, migrated to v2, 10,117 traces and FTS rows intact |
| Newer schema refused | `user_version = 99` → explicit refusal |
| FTS update correctness | Appending a term makes it match; stale terms are removed by the trigger |
| Compaction isolation | 0 conversation rows contain `[compaction]`; 73 system rows do |
| Legacy tool recovery | 10,368 tool traces, 0 named `unknown` |
| Textless turns preserved | 19 attachments, all with assistant text |

## Still open before phase 1 is complete

1. Full schema migration (the remaining ~18 tables) on top of the verified runner.
2. `external_id TEXT NOT NULL` as a physical constraint (table rebuild).
3. Vault writer implementing the durability contract, with the crash drill (A6).
4. Daemon, spool replay, and the plugin spike on real OpenCode 2.4.4.
5. `brain add` as the first non-import write path.
