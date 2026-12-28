# brain — design plan

OpenCode now connects through MCP. References to the former plugin in earlier
plans and reviews are historical. See the [current setup](../../README.md#give-the-memory-to-opencode).

Status: **implemented through phase 1 and most of phase 3** as of 2026-12-09. The design is
still the source of truth for what and why; see
[11-capture-status.md](11-capture-status.md) for the live state, verified limits, and the
handful of corrections to earlier claims. Phase 2 (entities) and encrypted export are not
implemented yet.

This plan is the source of truth for *what* we are building and *why*. It is deliberately
more detailed than the code that exists today, because the hard part is not the storage
engine — it is deciding what deserves to be remembered, what deserves to be trusted, and
how to keep a person's intent alive across models, sessions and compactions.

## What brain is

A local-first memory system for AI agents. It records what you said and what was answered,
distils that into durable facts, curates those facts into an evidence-backed profile, and
keeps a live model of what you are currently trying to do.

It is not a chat log, not a vector database with a UI, and not a clone of gbrain. It is a
small, auditable, single-user brain that any agent can talk to.

## Reading order

| File | Contents |
|---|---|
| [01-why.md](01-why.md) | The problem, the evidence, the definition of success |
| [02-architecture.md](02-architecture.md) | Daemon, adapters, wire protocol, failure behaviour |
| [03-data-model.md](03-data-model.md) | Tables, invariants, identifiers, indexes |
| [04-pipelines.md](04-pipelines.md) | Banking, extraction, consolidation, retrieval, backfill |
| [05-identity-intent.md](05-identity-intent.md) | Entity resolution, aliases, threads, decisions, questions |
| [06-operations.md](06-operations.md) | Vault, git, encryption, CLI, config, migration, doctor |
| [07-roadmap.md](07-roadmap.md) | Phases 0–8, exit criteria, acceptance tests |
| [08-risks.md](08-risks.md) | Risk register, open questions, known limits |
| [09-review.md](09-review.md) | First independent review, dispositions, what changed |
| [10-review-2.md](10-review-2.md) | Second and third reviews, verified defects, repairs |
| [11-capture-status.md](11-capture-status.md) | Current limitations and corrections to earlier durability claims |

## Principles

1. **Copy, never point.** brain owns its content. No foreign keys into a host's session
   database. Deleting an OpenCode session must be a non-event.
2. **Reading and writing have different guarantees.** Retrieval works through MCP alone.
   *Automatic* capture requires a host adapter; without one, banked turns become
   model-mediated, which is the failure this project exists to remove. Hooks are optional
   for reading and required for automatic writing, and `doctor` reports the difference.
3. **Ask, do not guess.** Identity, contradictions and missing facts are resolved by
   asking, once, with evidence. Never by inference from a pronoun.
4. **Stated beats inferred.** An inferred trait never outranks something the user said.
   Inference carries `origin: inferred`, a confidence, and its evidence.
5. **Everything is reversible.** Merges, promotions, and edits can be undone. Deletion is
   soft by default.
6. **Everything is visible.** The vault is plain markdown. If brain believes something,
   you can read the sentence and the traces behind it.
7. **Cheap path first.** Deterministic rules before models; FTS before vectors; a daemon
   before a distributed system.
8. **Degrade loudly.** If a model, a socket, or a queue fails, say so in `brain doctor`
   and in the CLI. Never fail silently.

## Locked decisions

| # | Decision | Rationale |
|---|---|---|
| 1 | Fork `elxecutor/brain`; do not merge gbrain's codebase | brain already has a working OpenCode plugin, SQLite storage and markdown export; gbrain is an MCP server with a different shape and a PGLite lock problem |
| 2 | gbrain becomes a read-only archive | Its data is useful; its architecture is not |
| 3 | Three tiers: `trace` → `engram` → `core` | Raw durability, atomic knowledge, curated identity — each with a different write path and trust level |
| 4 | Trace banks every user turn, full text | The only defence against compaction and session deletion |
| 5 | Assistant reply is attached at `session.idle` as turn-pair context | Extraction needs the question *and* the answer to resolve references |
| 6 | Entity index is built at **bank time** | Linking must not wait for extraction; "Deborah" must connect on the second mention, not the second consolidation |
| 7 | No pronoun or anaphora guessing | "she" is not a key. Resolution happens through explicit entity mentions and session-local binding only |
| 8 | Lite deterministic extraction at bank time | Dates, times, codes, URLs, emails, phones, money, identity patterns, corrections, negations — free and reliable |
| 9 | JSONL/HTTP daemon is the single writer | Removes the single-writer lock class of failure; enables multiple hosts and clients |
| 10 | SQLite is canonical for `trace`; the vault is canonical for the curated layer (core, threads, decisions, entities, engrams). Traces get a daily markdown export | 524 MB of trace as markdown means a commit per turn and a sync layer; the curated layer is where human-readable diffs actually matter |
| 11 | Retrieval: core always, top-K engrams, traces tool-only | Traces are too large to inject; engrams are the retrieval unit |
| 12 | Query-side entity cross-reference runs automatically | A list of 30 names must hit known entities without the model asking |
| 13 | Single `memory` tool with modes | One tool, many verbs — less prompt surface than six tools |
| 14 | Threads are first-class; completion does not delete | A finished report is still the evidence behind a CV |
| 15 | Decisions are first-class | Compaction destroys *constraints* more expensively than facts |
| 16 | Aliases: auto-link on hard identifiers, ask on soft match | "D. Fashidah" is not provably Deborah Fashidah |
| 17 | Encrypted export with `age`; nothing leaves the machine otherwise | Sharing is explicit and rare |
| 18 | Embeddings deferred to phase 3 | FTS5 + entity + recency covers phase 1–2; vectors are an upgrade, not a foundation |
| 19 | React web UI left unbuilt in v1 | CLI and plugin first; the UI earns its place later |
| 20 | Fork under `Xpektra7`; `origin` = fork, `upstream` = elxecutor | Keeps upstream sync possible without giving up a stable remote |
| 21 | `core_entry` plus `core_link` is the only authority for core membership; there is no `engram.tier` | Two representations of "promoted" can disagree after retirement or partial writes; one authority cannot |
| 22 | Identical names may coexist and are never merged by uniqueness | Two people named Deborah are a real case; uniqueness would silently conflate them, contradicting "ask, don't guess" |
| 23 | Capture is spool-first: the adapter persists locally before contacting the daemon, and only a persisted write is acknowledged | A socket that is down must degrade capture to "delayed", never to "lost" |
| 24 | The curated layer is vault-first: atomic file replace and fsync, then the index, then a batched git commit | A commit schedule is not a durability boundary; the file is |
| 25 | Reconstruction is defined table by table; `trace` is never rebuilt from the vault | The two tiers have different canonical sources and a blanket "rebuild everything" would delete traces |

## Model policy

Models are configuration, never assumptions.

| Job | Primary | Fallbacks | Notes |
|---|---|---|---|
| Extraction (trace → engram) | `deepseek-v4.1-flash:free` | `gpt-6-luna-fast`, `mimo-v2.6-flash:free` | Free tier must be able to run the system indefinitely |
| Consolidation (engram → core) | `gpt-6-luna` | `gpt-6-luna-fast`, `deepseek-v4.1-flash:free` | Paid model is an upgrade, not a dependency |
| Question generation | same as extraction | same | Emitted in the same call as `facts[]` |
| Entity disambiguation hints | none | — | Deterministic rules only in v1 |

If every model in a chain fails, the work is **queued, not lost**: traces remain
`extraction: pending` and `brain doctor` reports a degraded count. This is a direct lesson
from the 2026-12-06 billing failure, where a paid model became unusable mid-plan and
would have silently dropped work in a naive implementation.

## Review

An independent architecture review was commissioned on 2026-12-06 and is recorded in
[09-review.md](09-review.md), with every finding and its disposition. Accepted findings have
been folded into the chapters above: `artifact`, `extraction_run`, `consolidation_run` and
`retrieval_log` are in the schema; the daemon and the plugin spike moved into phase 1;
consolidation is manual by default; entity merging requires deterministic evidence; the
core has a retirement step.

Three findings remain open user decisions, listed in
[08-risks.md](08-risks.md#open-questions): storage ownership for the trace tier (markdown
vs SQLite primary), whether `thread.depends_on` survives, and when automatic consolidation
is switched on.

## Non-goals

- Not a multi-user or hosted service.
- Not a general RAG chatbot over documents (attachments are parsed only where explicitly
  supported; screenshots are out of scope for v1).
- Not a replacement for the host's conversation history — brain is additive.
- Not a knowledge graph of the world; only of what the user said.

## Glossary

| Term | Meaning |
|---|---|
| **trace** | One user turn plus the assistant reply that followed, stored verbatim |
| **engram** | One atomic, self-contained claim or event, with provenance |
| **core** | The curated, evidence-linked profile — the "digital twin" |
| **entity** | A person, organisation, project, place, credential, grant, event, or artifact |
| **thread** | A live intent: goal, status, outcome, related decisions |
| **decision** | A choice the user made, with rationale and the trace that produced it |
| **question** | A pending ambiguity brain wants resolved |
| **vault** | `~/.brain/vault/` — markdown files that are the canonical record **for the curated layer** |
| **index** | `~/.brain/index.db` — SQLite: canonical for trace, an index for the curated layer |
| **bank** | The act of writing a trace and its entity mentions |
| **promote** | Moving knowledge up a tier (trace → engram → core) |
