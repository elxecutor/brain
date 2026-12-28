# 05 — Identity, intent, and questions

Three mechanisms keep the brain from becoming a pile of text: **entities** (who/what),
**threads** (why), and **questions** (what is still unknown).

## 1. Entities

### What counts as an entity

`person`, `org`, `project`, `place`, `credential`, `grant`, `event`, `artifact`, `topic`.

A name seen once is still an entity — cheap to create, expensive to lose. The threshold for
*creating* is low; the threshold for *merging* is high.

### Resolution policy

Applied on every bank, in order. First match wins.

| Evidence | Action | Asking? |
|---|---|---|
| Exact normalized name | link | no |
| Exact known alias | link | no |
| Same email / phone / URL as an existing entity | link, add alias | no |
| Same full name + same organisation/project in the same session | link | no |
| Same full name across sessions, no other signal | link to the **best-evidenced** candidate, record the others as alternatives | yes, one ambiguity question |
| Initials + same surname (`D. Fashidah`) | candidate | yes |
| Edit distance ≤ 1 on a name ≥ 12 characters | candidate | yes |
| Same first name only (`Deborah`) | **do not link** | no candidate |
| Fuzzy match with contradictory facts | candidate, flagged `conflict` | yes |
| User says "same person" | merge | resolved |
| User says "different" | `distinct_from` both ways | never again |

**Same-name people.** Two entities may share a normalized name. When a mention matches more
than one, it is stored as `resolution: ambiguous` against every candidate and surfaced once
as "which Deborah is this — the one from AESS, or the one from the department?" The mention
is not dropped, and neither candidate is merged. A same-name match is never treated as proof
of identity, no matter how exact the string is.

**Session-local binding:** within one session, if the full name appears and later an initial
form appears, the initial is bound to the full name for that session only. Across sessions
this is not allowed. The session is the smallest unit in which "the Deborah we're talking
about" is unambiguous. If a session contains two people with the same name, the initial is
bound only when the surrounding evidence picks one; otherwise it stays ambiguous.

**No pronoun resolution, ever.** "She got the grant" produces no mention. If the assistant
replied "Deborah got the grant", extraction may use the assistant text as context to write
"Deborah Fashida received the grant" — but only if Deborah is *mentioned* in the turn pair.
A pronoun alone is not a mention.

### Aliases

`entity_alias` holds every surface form ever linked: full name, initials, nickname, email,
handle, organisation-specific name. Aliases are how `D. Fashidah` becomes findable without
being merged.

Merging:

1. Move aliases to the survivor, re-point mentions and engrams.
2. Set `merged_into` on the loser, `status: merged`.
3. Keep the loser's summary as an alias note.
4. `brain entity unmerge <loser>` reverses all four steps using the recorded merge event.

### Candidate queue

Candidates are generated silently at bank time and stored in `entity_candidate`. They never
block a turn.

Surfaces, in escalating order:

1. **End-of-session pointer** — one line, only when candidates exist:
   `2 possible duplicates to review — run brain review`.
2. **`brain review`** — batch UI, evidence shown side by side, `y / n / s`.
3. **Inline** — only if the current message is about the ambiguous entity, at most once per
   session, routed through the model's question tool rather than a custom UI.

Rejection writes `entity_link(kind: distinct)` in both directions and a `dedupe_key` so the
pair is never proposed again. Snoozing uses backoff (7, 30, 90 days) and can be woken early
by new evidence.

### Guardrails

- Never ask about a name seen once.
- Never ask the same pair twice.
- Never block a session on an answer.
- Never auto-merge on a numeric score alone; the gate is deterministic evidence
  (exact alias, hard identifier, or an accepted candidate).
- Ask budget: 1 inline question per session; 3 total questions per session from extraction.

## 2. Threads

### Why a thread is not a tag

A tag says "this mentions SIWES". A thread says "this is what I am trying to achieve, here is
what is done, here is what is next, and here is what depends on it". Tags cannot express
status, blockage, or consumption.

### Shape

| Field | Purpose |
|---|---|
| `slug`, `title` | stable handle and human label |
| `goal` | what "done" means, in one sentence |
| `intent` | why it exists — the part that decays fastest and matters most |
| `status` | `active`, `blocked`, `dormant`, `completed`, `abandoned` |
| `status_reason` | "blocked since Tuesday waiting on transcript" |
| `next_action` | one concrete step |
| `parent_id` | sub-thread (e.g. one application inside a scholarship cycle) |
| `salience` | ranking weight, user-adjustable via `pin` |
| `last_touched_at`, `stale_at`, `closed_at` | lifecycle |
| `outcome` | what actually happened |

### Lifecycle

```
proposed ──user confirms──▶ active ──▶ blocked ⇄ active
                              │            │
                              ├──▶ dormant ─┘   (silence, 14/30 days)
                              ├──▶ completed     (explicit, or goal met)
                              └──▶ abandoned     (explicit only)
```

- **Creation bar:** a thread must be mentioned in ≥ 2 sessions or created explicitly
  (`brain thread new`). One-session work is an engram with `kind: task`.
- **Dedupe before create:** compare against open threads by entity overlap and FTS
  similarity; if close, propose "is this the same as X?" instead of creating.
- **Depth ≤ 2**, and children require a parent.
- **Cap 6 open threads.** Beyond that, `brain review` proposes merges or closures.
- **Auto-dormant is allowed. Auto-abandoned is not.** Silence means paused, not dead.
- **A completed thread with an open blocking question cannot close.**

### Completion semantics

Closing a thread does four things:

1. writes a **digest engram**: what the project was, what was produced, the outcome;
2. proposes durable facts for core (roles, achievements, dates, numbers) — it does **not**
   promote them directly while consolidation is manual, because thread closure is not a
   consolidation run and would bypass the review gate;
3. sets `status: completed` with `outcome` and `closed_at`;
4. writes `thread_link(produced)` edges to artifacts and engrams.

The digest engram is enough for the closed thread to be useful immediately. Core promotion
waits for the next `brain core sync`, where the digest is one of the inputs.

It does **not** hide the thread from retrieval. Completed threads remain searchable, and
their engrams remain first-class. `depends_on` edges mean the CV thread still pulls SIWES
material even though the report thread is closed.

### Recurring obligations

Annual cycles (scholarships, renewals) are not the same thread re-opened. A `recurring`
template spawns a new thread instance (`parent_id` = template), which keeps history clean
and lets the briefing say "AESS 2027 opens in March" without resurrecting 2026's clutter.

### Proliferation controls, in order

1. creation bar (2 sessions or explicit);
2. dedupe proposal before create;
3. depth ≤ 2;
4. cap 6 open, with review;
5. briefing shows top 3–5 by recency × salience;
6. auto-dormant at 14/30 days.

## 3. Decisions

A decision is a fact with consequences. It needs to be visible at session start and checked
for violations, which is different from being searchable.

Shape: one row, one engram behind it.

| Field | Purpose |
|---|---|
| `statement` | "Tracker schema stays flat until 20 applications" |
| `rationale` | why |
| `alternatives` | what was rejected, so it is not re-proposed |
| `decided_at` | when |
| `status` | active / reversed / superseded |
| `supersedes` | prior decision id |
| `reversible_until` | optional, for trial decisions |
| `thread_id`, `trace_id`, `engram_id` | provenance |

A decision is created only when the user states a choice explicitly ("I decided", "let's go
with", "we'll do", "final answer"). Inferred preferences are engrams, not decisions.

Conflicts: if a new statement contradicts an active decision, the system raises a
`contradiction` question rather than silently changing the record.

## 4. Questions

### When to ask

Only when the answer changes something stored. Never for curiosity, never for trivia, never
for a fact that is already in the turn.

| Type | Example | Routed to |
|---|---|---|
| `disambiguation` | "Is 'D. Fashidah' Deborah Fashida?" | review queue |
| `alias` | "Does 'AESS' mean the AESS grant?" | review queue |
| `contradiction` | "Deadline was Mar 14, now Apr 2 — which is right?" | core proposal |
| `missing_fact` | "Which host country is the application for?" | `core/open-questions.md` |
| `temporal` | "'Next Friday' — 2026-12-11?" | engram date confirmation |
| `durability` | "Keep the allergy permanently?" | tier decision |
| `relationship` | "Is Karimu your teacher or supervisor?" | entity link confirmation |

### Generation

Questions are produced by extraction (same call, second array) and by consolidation
(contradictions and retirements). Extraction is instructed to be conservative: if the
answer is resolvable from the turn pair or the session, do not ask.

### Routing and budgets

- Max 3 per session, ranked: contradiction > disambiguation > missing fact > durability.
- Disambiguation and alias go to `entity_candidate` and the review queue.
- Contradiction goes to the core proposal queue.
- Missing facts go to `core/open-questions.md` and the review queue.
- Temporal questions rewrite the engram's date once answered.
- Inline only when the pending question blocks the *current* answer; everything else is
  batched into `brain review`.

### Surfaces

1. **CLI** — `brain review`, batch, with evidence.
2. **OpenCode** — the native question tool (`{ question, header, options[], multiple?,
   custom? }`). brain keeps the queue of record; the tool is presentation only. If the
   model does not call it, the question stays pending and is surfaced next session.
3. **MCP** — `memory_review` returns the pending set; answers come back through
   `memory_answer`.

### Answers

| Answer | Effect |
|---|---|
| Yes / merge | merge entities, re-point mentions, record alias, reversible |
| No / different | `distinct_from` both ways, never ask again |
| Free text | create engram, then core proposal |
| Skip | snooze with backoff |
| Repeatedly ignored | lower the frequency for that question type |
| Expired | a question about a passed deadline dies with it |

### Guardrails

- Deduplicate by `dedupe_key`; a resolved pair never reappears.
- Never block, never time out into a guess, never ask about something the user just said.
- Every question carries evidence ids so the answer is obvious without re-reading the
  session.

## 5. How identity, intent, and questions interact

```
trace ──mentions──▶ entity ──candidates──▶ question ──answer──▶ merge or distinct
  │                    │
  │                    └──1-hop──▶ related entities (retrieval hint)
  │
  └──engrams──▶ thread.produced ──▶ digest ──▶ core
                     │
                     └──depends_on──▶ other threads (SIWES → CV)
```

The loop is: mention → identity → ambiguity → question → answer → better identity. It is
the only "learning" in v1, and it is deterministic, visible, and reversible.
