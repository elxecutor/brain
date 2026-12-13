# 01 — Why brain exists

## The failure being fixed

Compaction is lossy by design. It keeps a summary that is good enough to continue the
current task, and discards the material that made the task possible: the constraints, the
rejected options, the reason a decision was made, the half-finished thread that will be
resumed three weeks later on a different model.

The observable symptoms:

- A new session cannot answer "what am I working on?" without being told again.
- The same context is re-explained, in slightly different words, every few days.
- A decision made in one session ("keep the tracker schema flat until 20 applications") is
  silently violated in the next.
- Material produced for one purpose ("the SIWES report contains all my internship detail")
  becomes unreachable for the next purpose ("write CV bullets from that internship").
- Switching models resets the relationship, even though the facts did not change.

Memory products usually solve the easy half: store text, embed it, retrieve similar text.
That fails here for a specific reason — the most valuable retrievals are **not similar**.
"Help me connect with 30 people from a webinar" has almost no lexical or vector overlap
with "Deborah was the 2024 AESS grant recipient". The link is a name in an index, not a
semantic neighbourhood.

## The person behind the requirement

One user (Imran, GitHub `Xpektra7`), one machine, five concurrent fronts:

| Thread | What it needs from memory |
|---|---|
| SIWES 1 report | the placement: organisation, role, dates, tasks, numbers, outcomes |
| Scholarship and grant applications | reusable evidence: achievements, essays, deadlines, eligibility, past submissions |
| CV | quantified experience, dates, skills, roles — the same evidence, different shape |
| Application tracker (a site being built) | how the user actually applies: stages, fields, statuses, notes |
| LinkedIn | positioning: engineering + grants + community, aimed at employers and funders |

These five are not separate projects. They consume the same evidence in different forms.
The SIWES thread is *finished* but it is the primary source for the CV and LinkedIn
threads. This is why "done" cannot mean "gone".

## The requirement, stated precisely

> Given a fresh agent, on any model, with no prior conversation, brain must be able to
> reconstruct: what the user is working on, why, what was already decided, and what the
> next step is — with enough evidence that the agent does not have to guess.

That is continuity of intent, not recall of facts. Facts are necessary but insufficient.

## Evidence from the current machine

Measured on 2026-12-06, before any code was written:

| Store | Content |
|---|---|
| `~/.local/share/opencode/opencode.db` → `session_v2` | 28 sessions, latest same day |
| `session_message` | 7,432 rows, ~524 MB of JSON |
| `session_part` | 1,808 rows |
| legacy `session` / `message` / `part` | 35 sessions, 4,969 messages, 20,689 parts |
| current session | 883 messages containing "siwes" |

Two conclusions:

1. The material already exists. The problem is not capture, it is **distillation and
   durability**. A backfill can recover months of context on day one.
2. Raw volume is large. 524 MB cannot be injected, summarised on every turn, or embedded
   cheaply. The tiering is a necessity, not an aesthetic choice.

## Why the existing options were rejected

**gbrain (MCP server, PGLite):** the right idea (portable memory over MCP), the wrong
shape for this job. It is a document store with search, not a tiered memory with entity
identity and intent. Its single-writer PGLite lock already blocks its own CLI while the
server runs — an operational failure mode that would be inherited. It stays as a
read-only archive.

**Plain vector memory (including brain as it exists today):** embeds everything, retrieves
nearest neighbours. This is why the existing brain has two tiers and FSRS decay but still
cannot answer "what am I working on?" — it has no notion of a thread, an entity, or a
decision. Similarity is the wrong primitive for identity and intent.

**Host-native memory (OpenCode's own session history):** exists, is deleted with the
session, is compacted, and is not portable across hosts. It cannot be the durability layer.

## What "good" looks like

A session starts. Before the user types anything, the agent has:

```
Open threads
- SIWES 1 report — completed; evidence retained for CV/LinkedIn
- Scholarships — 2 deadlines before 2026-12-20
- CV — waiting on the SIWES experience section
- Tracker site — schema drafted, not built
- LinkedIn — positioning: grants + engineering

Last decisions
- Tracker schema stays flat until 20 applications (2026-12-04)
- AESS application uses the long-form essay (2026-12-06)

People recently in play
- Deborah Fashida — AESS grant, webinar
```

Then the user types one line, and the agent continues as if it had been there all along —
on a model that has never seen the conversation.

## Success criteria

1. **Continuity:** the five threads above are reconstructed on a cold start, on a model
   that has never seen the history.
2. **Durability:** deleting the host session, or the entire host database, loses nothing.
3. **Precision:** a known name in a new context surfaces its entity card without a
   semantic match, and without merging two different people.
4. **Honesty:** every core claim can be traced to the trace that produced it; inferred
   claims are labelled and correctable.
5. **Restraint:** the system does not interrupt, does not ask trivia, and does not grow a
   question queue the user ignores.
6. **Operability:** `brain doctor` can explain, in one screen, what is healthy, what is
   degraded, and what is waiting.
