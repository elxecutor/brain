<div align="center">

<img src="assets/logo.svg" width="96" alt="brain logo">

# brain

*local-first, evidence-backed memory for AI agents*

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)
[![TypeScript](https://img.shields.io/badge/typescript-strict-3178c6?style=flat-square)](https://www.typescriptlang.org)
[![Bun](https://img.shields.io/badge/runtime-bun-000?style=flat-square)](https://bun.sh)

</div>

brain records what you said and what was answered, distils it into durable facts, curates
those facts into an evidence-backed profile, and keeps a live model of what you are working
on. It runs on one machine, with SQLite and a plain-markdown vault you can read and
diff.

MCP is the primary agent interface. The original OpenCode plugin remains in `plugin/`.
The [design notes](docs/plan/) describe the memory tiers; vector search is now implemented.

## Hybrid search and migration

`memory_search` and `brain search` combine SQLite BM25 across traces and active engrams
with local cosine search over active engrams using reciprocal rank fusion. Raw traces
remain searchable as history even when a derived claim is retracted. Use `kind: "engram"`
for current claims only. Thread adoption by query stays lexical to avoid unintended writes.

First use downloads quantized `Xenova/all-MiniLM-L6-v2` and embeds uncached claims.
Text stays local. Set `BRAIN_VECTOR_MODEL` to another compatible q8 feature extraction
model, `BRAIN_MODEL_CACHE` for model files, or `BRAIN_VECTORS=off` for lexical-only
operation. Model failures fall back to full text with a stderr warning. The disposable
`vectors.db` in `BRAIN_HOME` caches embeddings by model and content. Search scans active
claims linearly; initial indexing can be slow on large collections.

After initialization, stop `braind` and preview each trusted old shard with
`bun run brain import plugin --db /path/to/shard.db --dry-run`. Remove `--dry-run` to
copy permanent (`neocortex`) claim text and event timestamps into the current vault.
The source stays read-only. Choose shards carefully: the destination shares one scope.
Temporary memories, original vectors, tags, graph links and pin settings are not copied.
Repeating an import deduplicates claims. Disable the old plugin when switching clients.

## The ladder

| Tier | What it is | Where it lives | Canonical source |
|---|---|---|---|
| **trace** | One user turn plus the assistant reply, verbatim | SQLite | SQLite |
| **engram** | One atomic claim or event, with provenance | SQLite + vault markdown | vault |
| **core** | The curated, evidence-linked profile | SQLite + vault markdown | vault |

Engrams are never invented without evidence. A contradiction produces a question, not a
silent overwrite. Promotions, merges, retractions, and answers are reversible.

## Quickstart

```sh
git clone https://github.com/Xpektra7/brain
cd brain

bun install
# create ~/.brain and apply the schema
bun run brain init

# copy the OpenCode history in (read-only on the source database)
bun run brain import opencode

# see what it learned
bun run brain brief
bun run brain search "what am I building"
bun run brain doctor
```

`brain import opencode` reads `~/.local/share/opencode/opencode.db` and never writes to it.
`brain ingest opencode` is the incremental form; it only scans sessions changed since the
last watermark for that source.

### Capture as it happens

```sh
bun run brain start                  # spawn braind in the background
bun run brain start --ingest-every 300   # also ingest new sessions every 5 minutes
bun run brain status
bun run brain stop
```

Writes go through `braind` while it is running. If it is down, the CLI still writes
vault-first and the MCP server falls back to a direct write. The daemon is a single-writer
optimisation, not a durability requirement.

### Give the memory to OpenCode

```sh
bun run brain mcp-config --write
```

That merges `mcp.servers.brain` into `~/.config/opencode/opencode.json` (or
`$OPENCODE_CONFIG`), keeps every other key, and backs up the previous file. Restart OpenCode
to load it. The server exposes:

- `memory_search` — search engrams and traces
- `memory_context` — the core block plus relevant engrams for a task
- `memory_read` — read an engram, trace, thread, or decision
- `memory_thread` — list threads with next actions and recent decisions
- `memory_entity` — look up an entity by id, name, or alias, with linked engrams
- `memory_add` — store a claim, forwarding to the daemon when it is up

It also serves the `brain://briefing` resource. `brain mcp-config` without `--write`
prints the JSON entry instead.

### Run it as a service

```sh
bun run brain unit --install
systemctl --user daemon-reload
systemctl --user enable --now brain.service
```

`brain unit` prints the unit; `--install` writes it to
`$XDG_CONFIG_HOME/systemd/user/brain.service` and never enables it for you.

## Extraction

```sh
bun run brain extract --rules     # deterministic rules, free
bun run brain extract --llm       # model extraction, resumable and batched
bun run brain extract --llm --dry-run
```

LLM extraction uses `OPENAI_BASE_URL` / `OPENAI_API_KEY` (or `BRAIN_EXTRACT_*`), defaults to
`deepseek-v4.1-flash:free`, and stores its bookkeeping in `extraction_run` and `model_call`.
Failed batches are split to isolate the poison trace; failed traces stay queued and are
reported by `brain doctor`, never dropped.

Extraction never scans assistant text for claims and never resolves a pronoun.

## Curation

```sh
bun run brain add "User is building PayProof" --kind fact --predicate project
bun run brain consolidate                 # merge exact duplicate claims
bun run brain core sync                   # propose core entries from identity facts
bun run brain core sync --apply
bun run brain core promote <engram-id>
bun run brain engram list --status all
bun run brain engram retract <engram-id>
bun run brain core retract <core-id>
bun run brain question list
bun run brain question answer <id> "Lagos" --promote
bun run brain question dismiss <id> --reason "stale"
bun run brain review                    # one queue: candidates, questions, disputes
```

Entities carry people, projects, organisations, and places. Identity and aliases live in the
vault, and merges are reversible without moving rows:

```sh
bun run brain entity add "Deborah Fashidah" --type person --alias Deborah --summary "Design lead"
bun run brain entity add PayProof --type project
bun run brain entity link PayProof <engram-id> --as object
bun run brain entity scan              # find known names in conversation text
bun run brain entity candidates        # queue soft matches for review
bun run brain entity accept <cand-id> --winner <entity-id>
bun run brain entity reject <cand-id> --reason "different people"
bun run brain entity merge <source> <target>
bun run brain entity unmerge <source>
```

Threads and decisions are first-class:

```sh
bun run brain thread new PayProof --goal "ship the checkout" --next "finish the footer"
bun run brain thread adopt payproof --query PayProof
bun run brain decision add "Use SQLite for the index" --thread payproof --rationale "single user"
bun run brain brief --thread payproof
```

## Durability

- The curated layer is **vault-first**: write the markdown file atomically (tmp + fsync +
  rename + directory fsync), then update the index, then commit in batches. A crash can
  leave the vault ahead of the index; `brain reindex` repairs it. The index is never ahead.
- The daemon writes a spool record with `fsync` before applying it. Replay is idempotent.
  Malformed spool files are retained and reported.
- `brain reindex --check` is a drift canary. `brain reindex` rebuilds the curated tables from
  the vault and never reconstructs `trace`.
- `brain backup --out PATH` uses `VACUUM INTO` for a consistent SQLite snapshot.

Storage layout:

```
~/.brain/
  index.db        SQLite: trace, engram, core, threads, decisions, questions
  vault/          canonical markdown for the curated layer (git repo)
  spool/          crash-safe daemon writes
  logs/braind.log
  braind.sock
```

Set `BRAIN_HOME` to use a different directory (tests and scratch brains do this).

## Status

Working and verified on live data: schema v6, OpenCode import/ingest, FTS search, vault
writes and reindex, manual engrams/threads/decisions, daemon + spool, rule and LLM
extraction, exact-claim consolidation, core seeding and promotion, question answering and
contradiction resolution, manual entities with aliases and reversible merges, MCP server,
systemd unit generation, drift canary, and backups.

Not implemented yet: automatic entity creation at bank time and soft-match candidates,
automatic core demotion, fuzzy consolidation, encrypted `age` export, and the OpenCode
plugin capture spike (deferred until it can run in a sandbox). See [`docs/plan/07-roadmap.md`](docs/plan/07-roadmap.md) for the
phase-by-phase state.

## Development

```sh
bun test core          # core + CLI integration tests
bun run brain doctor   # schema, freshness, drift, warnings
```

The design documents in [`docs/plan/`](docs/plan/) are the source of truth for *what* and
*why*; code follows them. Style: TypeScript strict, ESM, double quotes, semicolons, 2-space
indent.

## License

MIT. See [LICENSE](LICENSE).
