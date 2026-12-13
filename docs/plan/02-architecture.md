# 02 — Architecture

## Shape

```
                    ┌─────────────────────────────────────┐
   OpenCode ───────▶│  plugin adapter (V1 hooks)          │──┐
   Claude Code ────▶│  hooks adapter (if provided)        │  │
   Cursor / Zed ───▶│  MCP client                         │  │
   CLI / cron ─────▶│  brain CLI                          │  │
                    └─────────────────────────────────────┘  │
                                                             ▼
                                             ┌──────────────────────────┐
                                             │  braind                  │
                                             │  single writer            │
                                             │  unix socket + HTTP       │
                                             │  ~/.brain/braind.sock     │
                                             └────────────┬─────────────┘
                                                          │
                        ┌─────────────────────────────────┼──────────────────────┐
                        ▼                                 ▼                      ▼
                 ┌─────────────┐                  ┌─────────────┐        ┌─────────────┐
                 │ index.db    │                  │ vault/      │        │ model queue │
                 │ (SQLite)    │                  │ (markdown)  │        │ (jobs)      │
                 └─────────────┘                  └─────────────┘        └─────────────┘
```

`braind` is the only process that writes SQLite. Everything else is a client. This is the
core operational decision, and it exists because the alternative failed in practice: a
server holding the database lock while the CLI cannot write is a self-inflicted outage.

## Why a daemon for a single user

| Concern | In-process plugin | Daemon |
|---|---|---|
| Multiple hosts sharing one brain | impossible | natural |
| Single-writer lock conflicts | recurring | eliminated by design |
| Long-running consolidation | competes with the turn | runs out of band |
| Upgrade without restarting the agent | no | yes |
| Failure surface | one process | one process + socket |

The cost is a socket, a lock file, and a supervisor. That cost is paid once and is small
compared to re-implementing capture for every host.

## Process model

- `braind start` — starts the daemon, writes `~/.brain/braind.pid`, binds the unix socket.
- `braind status` — health, queue depth, degraded counts, last consolidation.
- `braind stop` — graceful drain: finish the current job, flush, checkpoint WAL, exit.
- Singleton enforcement: `flock` on `~/.brain/braind.lock`. A process that does **not** own
  the lock must never start a second writer. If the lock is held and the socket is dead, the
  holder is presumed alive-but-stuck: wait, report it, and let a human or the supervisor
  restart it. Only a process that *acquires* the lock may remove a stale socket and rebind.
  Deleting the socket while another holder is alive is how two writers end up on one file.
- Autostart: the OpenCode plugin checks the socket on load; if absent, it spawns
  `braind start` detached and retries for up to 2 seconds. If that fails, it degrades.

## Degraded mode (must be designed, not discovered)

If `braind` is unreachable:

1. **Capture is spooled first, always.** The adapter appends the turn to
   `~/.brain/spool/<date>.jsonl` (`O_APPEND`, one JSON object per line, `fsync`) **before**
   it attempts the socket, and only then sends. A turn is acknowledged to itself as captured
   when the spool write returns, not when the daemon answers. The daemon replays the spool on
   next start, idempotently, keyed by the turn's deterministic trace id; replay may repeat,
   but it cannot duplicate. Partial trailing lines are discarded on replay and reported.
2. **Retrieval falls back to the last known briefing**, cached at
   `~/.brain/cache/briefing.md`, plus an explicit note in the injected context:
   `brain: offline — briefing may be stale (last synced 2026-12-06T20:14Z)`.
3. **The agent is told.** The plugin injects one line, so the model does not pretend to
   remember. Silence would create false confidence, which is worse than no memory.
4. `brain doctor` reports the spool depth and the age of the cache.

## Wire protocol

HTTP/1.1 over a unix socket, JSON bodies. Deliberately boring: any language can be an
adapter in an afternoon.

### Capture

```
POST /v1/turn
{
  "source": { "kind": "opencode", "external_id": "ses_...", "project": "/home/xpektra" },
  "message": { "external_id": "msg_...", "role": "user", "text": "...", "at": 1765000000000 },
  "model": { "provider": "tokenharbor", "id": "deepseek-v4.1-flash:free" }
}
→ { "trace_id": "trc_...", "entities": [...], "rules": {...} }

POST /v1/turn/:trace_id/complete
{ "assistant_text": "...", "at": 1765000009000 }
→ { "trace_id": "trc_...", "extraction": "queued" }
```

### Retrieval

```
POST /v1/context
{ "text": "...", "session": "ses_...", "budget_tokens": 2000, "mode": "turn" | "session_start" }
→ { "core": "...", "threads": [...], "entities": [...], "engrams": [...], "degraded": false }

POST /v1/search   { "query": "...", "k": 8, "kinds": ["engram","trace","entity"] }
POST /v1/entity   { "id" | "name": "...", "expand": 1 }
POST /v1/thread   { "id" | "status": "active" }
POST /v1/timeline { "entity_id": "...", "from": 0, "to": 0 }
```

### Feedback and questions

```
POST /v1/feedback       { "target": "eng_...", "signal": "useful" | "wrong" | "pin" }
POST /v1/question/:id/answer  { "answer": "yes" | "no" | "text...", "source": "inline" | "review" }
POST /v1/question/:id/snooze  { "until": 1766000000000 }
```

### Health

```
GET /v1/health  → { "ok": true, "db": "ok", "queue": {"pending": 3}, "degraded": {...}, "vault_dirty": false }
GET /v1/stats   → counts by tier, entity count, pending questions, last consolidation
```

Every endpoint is idempotent where it matters: `turn` by `(source, external_id)`,
`complete` by `trace_id`, `feedback` by `(target, signal, trace_id)`.

## Adapters

| Adapter | Capture | Injection | Status |
|---|---|---|---|
| OpenCode plugin | `chat.message` + `session.idle` | `experimental.chat.system.transform` | phase 4, primary |
| MCP client | model calls `memory add` | model calls `memory context`; `brain://briefing` resource | phase 4, portable |
| CLI | `brain add` | `brain context` | phase 1 |
| Claude Code hooks | `SessionStart` / `Stop` | `UserPromptSubmit` | later, same protocol |
| Cursor / Zed | MCP only | MCP only | later, degraded by nature |

### OpenCode specifics (verified 2026-12-06)

- OpenCode is **v2.4.4**; `@opencode-ai/plugin` is **1.18.5**.
- The V1 hook surface is still shipped in that package: `chat.message`, `chat.params`,
  `chat.headers`, `tool.execute.before`, `tool.execute.after`, `tool` (custom tools),
  `event`, `config`, `experimental.chat.system.transform`,
  `experimental.chat.messages.transform`, `experimental.session.compacting`,
  `tool.definition`.
- The V2 `effect` plugin API **does not expose session, tool, or event domains** — its
  `PluginContext` has only `options, agent, aisdk, catalog, command, integration, plugin,
  reference, skill`. It cannot capture turns. V1 hooks remain the only viable seam.
- Whether 2.4.4 loads a V1-style plugin in practice must be proven with a hello-world
  spike before phase 1 ends. If it fails, capture falls back in this order: (1) the V2
  `aiSDK.language` wrapper, which sees prompts and completions but not turn boundaries, so
  the adapter reconstructs them; (2) a read-only tail of `opencode.db`, which is stale by a
  write interval and cannot see a turn before commit. Both are worse than hooks and are
  reported as degraded; neither is a silent substitute.
- OpenCode exposes a native **question API**: `QuestionV2Info { question, header,
  options[], multiple?, custom? }`, with list/reply/reject endpoints and
  `EventQuestionAsked`. Questions are *created* by the model calling the built-in
  `question` tool; brain cannot push one directly. Therefore brain keeps the queue of
  record and instructs the model to ask, rather than inventing a UI.
- `session.idle` exists in both API generations and is the turn-completion signal.

### MCP specifics

- Exposed tools: `memory_search`, `memory_context`, `memory_add`, `memory_entity`,
  `memory_thread`, `memory_feedback`.
- Exposed resources: `brain://briefing`, `brain://core/profile`, `brain://threads/active`.

The OpenCode adapter registers one tool, `memory`, with a `mode` parameter. Same surface for
MCP hosts, split into namespaced tools because MCP prefers explicit tool names:

| `mode` | Behaviour |
|---|---|
| `search` | query engrams; returns id + snippet + date, never the full payload |
| `read` | full record by id (engram, entity, trace, thread) |
| `entity` | entity card, aliases, mentions, 1-hop neighbours |
| `timeline` | chronological mentions/engrams for an entity |
| `trace` | raw trace text, paginated; tool-only |
| `add` | manual capture, same path as a banked turn |
| `reinforce` | mark as confirmed/useful; adjusts ranking |
| `forget` | retract or delete, with the same three levels as the CLI |

Search returns identifiers and snippets so the model must opt into the expensive full read.
- A short instruction block is installed into hosts that support project instructions
  (equivalent to the existing `AGENTS.md` gbrain block), telling the agent to call
  `memory_context` at session start. This is the honest substitute for a hook.
- **Limitation:** without a hook there is no automatic per-turn injection and no automatic
  capture. Quality degrades to model-mediated memory. This is documented, not hidden.

## Runtime

- **Bun** for the daemon, CLI, and plugin (OpenCode runs plugins under Bun; `bun:sqlite`
  has FTS5 and `loadExtension`). Node `>= 22.5` remains viable for the CLI
  (`node:sqlite` has FTS5 but no `vec0`).
- No native build step in the default path. `usearch` and `@huggingface/transformers` are
  removed from the critical path at phase 0 and reintroduced only if embeddings need them.
- Single repository, `plugin/` for the OpenCode adapter, `core/` for the shared library,
  `cli/` for `brain`, `daemon/` for `braind`.

## What is removed from today's brain

| Existing | Fate |
|---|---|
| `neocortex` / `hippocampus` tiers | replaced by `engram` / `core`; `trace` is new |
| shard rotation + `shard-manager.ts` | removed; one database, one writer |
| usearch HNSW index | deferred to phase 3 |
| `@huggingface/transformers`, `franc-min`, `stopword` | removed from phase 0–2 |
| React web UI | unbuilt, kept in tree |
| `memory` tool modes `addEphemeral`, `workspace`, `traverse` | replaced by the new mode set; `traverse` survives as `entity --expand` |
| graph auto-linking by similarity | replaced by entity links, thread links, and explicit relations |

## Failure behaviour summary

| Failure | Behaviour |
|---|---|
| Daemon down | spool capture, stale briefing, injected warning, doctor reports |
| Model down | job stays queued, trace stays `pending`, doctor reports count |
| Disk full | capture fails loudly before acknowledging; never partial-write a trace |
| DB corrupt | `brain reindex` rebuilds from vault; traces are the only unrecoverable loss |
| Vault dirty (uncommitted) | doctor warns; `brain sync` commits |
| Socket stale | lock holder rebinds; a non-holder waits and reports, then degraded |
