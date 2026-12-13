# 08 — Risks, limits, open questions

## Risk register

Ranked by expected damage, not by likelihood.

### R1 — No automatic capture

**Risk:** OpenCode 2.4.4 does not load a V1-style plugin, or the hook surface changes again.
Without a turn hook, capture becomes model-mediated, which is exactly the gbrain failure the
user is escaping.

**Mitigation:** hello-world spike in phase 1, before the schema is frozen for capture.
Parallel path: the adapter may tail `opencode.db` read-only (WAL, `?mode=ro`,
`busy_timeout`) and reconstruct turns. The core stays host-agnostic; only the adapter is
allowed to know about a host's storage.

**Detection:** `doctor` shows `last trace` age. If it exceeds the session activity, capture
is broken.

### R2 — Consolidation drift

**Risk:** core accumulates confident, evidence-linked statements that are wrong or stale. The
user trusts it because it cites evidence, and the evidence never expires.

**Mitigation:** supersession edges, `as_of` on evidence, retirement of stale entries, core
budget, contradiction questions, changelog, and automatic consolidation disabled until the
drift canary passes.

**Detection:** canary engram still retrievable; `doctor` coverage counts; a weekly diff of
core changes reviewed by the user.

### R3 — Extraction noise poisons retrieval

**Risk:** a free model produces vague, pronoun-laden, or duplicate engrams. BM25 IDF
degrades, top-K fills with repetition, and the brain looks busy but is useless.

**Mitigation:** schema validation (no pronouns, minimum length, entity resolution), dedupe
by normalized claim, simhash clustering, precision spot-checks in `brain review`, and a
hard gate before auto-consolidation.

**Detection:** precision sample; ratio of engrams with evidence; duplicate rate per query.

### R4 — Silent capture loss

**Risk:** the daemon is down, the plugin writes nothing, and the user only notices weeks
later when a thread is missing.

**Mitigation:** the adapter writes to the spool **before** attempting the socket; replay is
idempotent; the briefing carries a freshness line; `doctor` reports spool depth.

**Detection:** spool non-empty for more than one session; freshness line in the briefing.

### R5 — Injection budget bloat

**Risk:** core always injected plus a per-turn briefing grows until it consumes the context
window and the model loses the actual conversation.

**Mitigation:** structural budgets (core ~150 rows, briefing ~3.5k tokens, turn ~2k,
entity cards 5 × 50), session-start briefing computed once and cached, adaptive top-K from
the remaining budget.

**Detection:** `retrieval_log.tokens_injected` p95; `doctor` warns above 80% of budget.

### R6 — Entity merge error

**Risk:** two different people are merged, and every subsequent answer inherits the mistake.

**Mitigation:** no automatic identity merges; deterministic gate; candidate queue with
evidence; reversible unmerge; `distinct_from` tombstones; session-local binding only within
a session.

**Detection:** merge events in the changelog; a `doctor` check that no entity has more than
one canonical person identity without an explicit user link.

### R7 — Question fatigue

**Risk:** the system asks too much, the user ignores it, the queue grows, and the feature
becomes noise.

**Mitigation:** max 3 per session, 1 inline; ranked by consequence; snooze with backoff;
frequency adaptation per type; questions expire.

**Detection:** answer rate per type; queue age; ignored-question count.

### R8 — Model availability and billing

**Risk:** a paid model becomes unavailable mid-run (observed 2026-12-06) and work is
silently dropped.

**Mitigation:** per-task fallback chains, free-tier primary, `extraction: pending` never
lost, `model_call` audit, `doctor` degraded count.

**Detection:** failed `model_call` rows; pending traces older than 24 h.

### R9 — Vault/database divergence

**Risk:** markdown and SQLite disagree, and neither is obviously right.

**Mitigation:** one writer; the curated file is written and fsynced **before** the index, so
the vault is always ahead or equal, never behind; `reindex` is the arbiter; `doctor --deep`
compares content hashes, not counts; git for the curated layer.

**Detection:** `doctor --deep` drift report; a crash between file and index is detected as
"vault ahead" and repaired, never as data loss.

### R10 — Backfill damages history

**Risk:** the importer writes to the source database, or mis-orders turns, and the timeline
lies.

**Mitigation:** open read-only inside one `BEGIN` snapshot, never checkpoint the host WAL,
checksum the file before and after, deterministic ids, ordering by `(time_created, seq, id)`,
full content stored (no silent truncation), malformed rows counted and reported, and
duplicate tool ids with different payloads reported as conflicts rather than deduplicated.

**Detection:** checksum comparison; malformed/conflict counters in the import report;
spot-check 10 random sessions against the UI.

### R11 — Scope creep

**Risk:** nine phases, a fork to port, and no usable product for months.

**Mitigation:** the v1 definition in 07; the cut list in 09 and 10; the recovery contract
before breadth; phase exit criteria on real data; `retrieval_log` decides what to build next.

### R12 — Privacy leak through export

**Risk:** an unencrypted bundle, or a wrong recipient, exposes the entire personal record.

**Mitigation:** encryption mandatory, streamed (never a plaintext intermediate), checksum
printed, recipient confirmation, `age` only (no fallback).

### R13 — Unverified recovery

**Risk:** the durability story is believed but never tested, so the first real crash is also
the first restore attempt.

**Mitigation:** the destructive drill (A6) on a scratch copy, at every boundary between
spool, SQLite, vault and git. `doctor` reports the age of the last verified backup.

**Detection:** a backup with no restore record is flagged in `doctor`.

## Known limits (documented, not defects to fix in v1)

1. **Screenshots and PDFs.** If a name list or a certificate arrives as an image, there is
   no OCR in v1. The entity cross-reference cannot see it. Files must be text, or the user
   must paste the text.
2. **Aliases are not perfect.** `D. Fashidah` is a candidate, not a certainty. A nickname
   with no shared token ("Bisi" for "Abisola") will not be proposed at all.
3. **Names never mentioned cannot be surfaced.** Asking "who should I follow up with?" with
   no names can only surface salient entities, not everyone the user has ever met.
4. **No pronoun resolution.** "She got it" produces nothing. This is deliberate.
5. **Cross-session binding is deliberately conservative.** Two people named Deborah stay
   separate until the user says otherwise.
6. **Free-tier rate limits.** The backfill is 1,457 conversations across 60 sessions, a
   multi-day extraction job on free tiers.
7. **Entity scale.** 2,000–5,000 entities is comfortable (exact lookup < 1 ms, fuzzy over the
   full set 10–30 ms, a 30-name cross-reference < 50 ms). 100k is still interactive; traces
   are what grow.
8. **No semantic similarity in v1.** FTS5 + entity + recency. Paraphrases that share no
   tokens will miss until embeddings land in phase 3+.
9. **The daily markdown export is for reading.** It is not a lossless restore format, and
   `reindex` will not accept it as one. Trace durability comes from SQLite plus `brain
   backup`, not from the vault.
10. **Content is stored under a safety cap, not analysed for size.** Assistant text is
    capped at 8 MB and tool output at 4 MB per row; on the current corpus nothing is clipped
    (0 of 11,917 traces), and any clip is counted in `doctor` rather than hidden.

## Open questions

| # | Question | Owner | Default if unresolved |
|---|---|---|---|
| 1 | Is markdown canonical for trace, or only for the curated layer? | user | **resolved 2026-12-07:** SQLite canonical for trace, daily markdown export |
| 2 | Does the thread model need `depends_on`, or only `parent_id`? | user | **resolved 2026-12-07:** keep `depends_on` |
| 3 | Automatic consolidation on by default, or manual until the drift test passes? | user | **resolved 2026-12-07:** manual until the drift canary (A3) passes |
| 4 | Embedding backend at phase 3: `sqlite-vec` via `loadExtension`, `usearch`, or pure-JS cosine? | implementation | benchmark all three on the real corpus |
| 5 | Should trace be compressed after 12 months? | user | keep raw; revisit at 5 GB |
| 6 | Per-project scoping: one global brain, or project-scoped views? | user | global brain, project as metadata |
| 7 | Does `brain review` need a TUI, or is a numbered prompt enough? | implementation | numbered prompt first |
| 8 | Retention for tool traces (30 days proposed) | user | 30 days |
| 9 | Do threads need a `salience` the user can set, or is recency enough? | implementation | recency × explicit pin |
| 10 | Should the OpenCode adapter tail `opencode.db` in addition to hooks? | implementation | only as a fallback, not in parallel |

## Assumptions that would invalidate the design

- OpenCode keeps a plugin surface that can observe turns at all. If not, brain becomes an
  MCP memory that the model must call, and the automatic-continuity promise weakens to
  "continuity when the model cooperates".
- The user stays on one machine. Multi-device sync would require conflict resolution that
  this design deliberately avoids.
- The vault remains readable by a human without brain. If it stops being readable, the
  durability argument collapses.
