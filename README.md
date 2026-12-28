<div align="center">

<img src="assets/logo.svg" width="96" alt="brain logo">

# brain

*Local-first agent memory with cited search, a Markdown vault, and MCP*

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)
[![TypeScript](https://img.shields.io/badge/typescript-strict-3178c6?style=flat-square)](https://www.typescriptlang.org)
[![Bun](https://img.shields.io/badge/runtime-bun-000?style=flat-square)](https://bun.sh)

</div>

Save a decision in one session and ask your agent for its source in the next.
Brain searches local SQLite records and links each saved claim to its evidence.
You can inspect the curated memory in a Git-backed Markdown vault or connect an
agent through the Model Context Protocol (MCP).

[Quickstart](#quickstart) · [Connect OpenCode](#give-the-memory-to-opencode) · [Search](#hybrid-search) · [Contributing](CONTRIBUTING.md)

## Quickstart

Install [Bun](https://bun.sh/) and Git. Run these commands in a Unix shell.
The example uses keyword search so you can try it without a model download.

```sh
git clone https://github.com/elxecutor/brain.git
cd brain
bun install --frozen-lockfile
bun run brain init
bun run brain add "Atlas uses SQLite for local storage"
BRAIN_VECTORS=off bun run brain search Atlas
```

`add` prints a claim ID (`eng_…`) and an evidence ID (`trc_…`). Search should
return the Atlas sentence. Run `bun run brain search Atlas` to include local vectors.

> [!TIP]
> Brain defaults to `~/.brain`. For a disposable example, run
> `export BRAIN_HOME="$(mktemp -d)"` before `init`. Use a persistent directory
> before configuring clients or importing history.

### Give the memory to OpenCode

```sh
bun run brain mcp-config --write
```

That merges `mcp.servers.brain` into `~/.config/opencode/opencode.json` (or
`$OPENCODE_CONFIG`), keeps every other key, and backs up the previous file. The server exposes:

- `memory_search` — search engrams and traces
- `memory_context` — the core block plus relevant engrams for a task
- `memory_read` — read an engram, trace, thread, or decision
- `memory_thread` — list threads with next actions and recent decisions
- `memory_entity` — look up an entity by id, name, or alias, with linked engrams
- `memory_add` — store a claim, forwarding to the daemon when it is up
- `memory_graph` — follow evidence, corrections, threads and entity backlinks up to three hops
- `memory_feedback` — persist a usefulness vote across restarts. Ranking uses the latest
  vote per claim, limited to 256 recent claims, with a 24-hour half-life.

It also serves the `brain://briefing` resource. `brain mcp-config` without `--write`
prints the JSON entry instead.

The stdio server accepts newline-delimited JSON-RPC requests up to 1 MiB each.
Initialize once per connection. Oversized requests are discarded through the
next newline, and the server continues processing subsequent requests.

### Other clients and automatic recall

For any stdio MCP client, use command `bun` with arguments
`["/absolute/path/to/brain/cli/src/main.ts", "mcp"]`. Pass `query` to `memory_context`
for cited claims across threads alongside the briefing.

Optional prompt hooks read the same database. They expose retrieved text to the client
and its model. Use a separate `BRAIN_HOME` for each trust boundary.

- OpenCode 2: add `/absolute/path/to/brain/adapters/opencode-v2` to the `plugins`
  array. The context hook adds cited claims to the outgoing model request.
  `adapters/opencode.ts` is for legacy clients only.
- Claude Code: register `bun /absolute/path/to/brain/adapters/claude.ts` as a
  `UserPromptSubmit` command hook. It reads the event on stdin and emits `additionalContext`.

Hooks only recall active claims. They do not save prompts or start background services.
Run `bun scripts/recall-eval.ts` for a six-query synthetic smoke test. Compare with
`BRAIN_VECTORS=off bun scripts/recall-eval.ts` or enable `BRAIN_RERANK=on`.
Each run uses an isolated database and prints rank, stale hits and per-query latency.
`bun scripts/client-smoke.ts` runs both installed clients with a temporary home and
a loopback model stub. Set `CLAUDE_BIN` to override the `claude` executable.

## Import OpenCode history

> [!WARNING]
> Import copies conversations into your local database. Connected agents can send
> retrieved passages to their model provider. Import only history you intend to share.

```sh
bun run brain import opencode
bun run brain search "what am I building"
bun run brain doctor
```

`brain import opencode` reads `~/.local/share/opencode/opencode.db` and never writes to it.
`brain ingest opencode` is the incremental form; it only scans sessions changed since the
last watermark for that source.

### Capture as it happens

```sh
bun run brain start --ingest-every 300   # ingest new sessions every 5 minutes
bun run brain status
bun run brain stop
```

For manual ingestion, start with `bun run brain start` instead.

Writes go through `braind` while it is running. If it is down, the CLI still writes
vault-first and the MCP server falls back to a direct write. The daemon is a single-writer
optimisation, not a durability requirement.

## Hybrid search

`memory_search` and `brain search` combine SQLite BM25, local cosine search and exact
entity aliases. Text search tries all terms first, then ranks partial matches by query
coverage using English word prefixes. Equal text scores prefer newer records. Vector
matches supplement the strongest text hits and retain full weight on semantic-only
queries. Results cite up to five evidence IDs. Search follows explicit replacements
and filters expired claims. Use `kind: "engram"` for current claims only or `kind: "trace"`
for historical evidence, including retracted material. Thread adoption stays lexical.

First use downloads quantized `Xenova/all-MiniLM-L6-v2` and embeds uncached claims.
Text stays local. Set `BRAIN_VECTOR_MODEL` to another compatible q8 feature extraction
model, `BRAIN_MODEL_CACHE` for model files, or `BRAIN_VECTORS=off` for lexical-only
operation. Model failures fall back to full text with a stderr warning. The disposable
`vectors.db` in `BRAIN_HOME` caches embeddings by model and content. For 64 or more records,
Brain uses an in-memory USearch HNSW index with exact cosine fallback. MCP reuses it
until the indexed source changes. On schema v9, unrelated writes no longer require
reading every claim or trace to check freshness. Cold indexing can take time.

Semantic coverage includes active claims and all captured history by default. Brain
uses the embedding model's tokenizer to index overlapping passages and returns each
record once. Precompute
embeddings with `bun run brain index-vectors` before serving a large archive. The HNSW
graph is built in memory, so the whole index must fit in RAM. Set `BRAIN_TRACE_WINDOW=0`
for claims only or a positive integer for the latest N traces. Full-text search still
covers the archive.
`BRAIN_RERANK=on` downloads a second local model (`Xenova/ms-marco-MiniLM-L-6-v2`)
to rescore up to 12 candidates. It cannot recover a candidate filtered out before ranking.

### Passage indexing

Brain splits text at paragraphs, Markdown headings, rules, top-level list items
and fenced code. Oversized code blocks use comment boundaries when dense enough;
other long blocks use sliding windows. Matched neighboring passages are merged
from the source text so overlap appears once. Use `memory_read` for the full record.

| Environment variable | Default | Meaning |
| --- | ---: | --- |
| `BRAIN_CHUNK_TOKENS` | 200 | Target token count before model special tokens |
| `BRAIN_CHUNK_OVERLAP_TOKENS` | 50 | Tail carried forward when space permits; must be smaller than the target |
| `BRAIN_CHUNK_SNAP_TO_BOUNDARY` | true | Prefer structural and whitespace boundaries |
| `BRAIN_CHUNK_SNAP_MAX_DRIFT` | 10 | Extra tokens allowed when snapping, within the model window |
| `BRAIN_CHUNK_CONTEXT` | 0 | Extra neighboring passages on each side of a vector hit |

`chunks.db` stores derived offsets, parent IDs, passage order, model and token counts
locally. The original claims and traces stay intact. Existing complete v0.0.1
vector caches retain their old windows until you run `bun scripts/re-chunk.mjs`
(equivalent to `bun run brain index-vectors`). Run this after changing the model
or splitting settings, then restart MCP clients. The rebuild honors `BRAIN_TRACE_WINDOW`
and reuses matching cached embeddings. Stale settings trigger keyword fallback.

### Migrate the legacy plugin

After initialization, stop `braind` and preview each trusted old shard with
`bun run brain import plugin --db /path/to/shard.db --dry-run`. Remove `--dry-run` to
copy permanent (`neocortex`) claim text and event timestamps into the current vault.
The source stays read-only. Choose shards carefully: the destination shares one scope.
Temporary memories, original vectors, tags, graph links and pin settings are not copied.
Repeating an import deduplicates claims. Disable the old plugin when switching clients.

## Memory tiers

| Tier | What it is | Where it lives | Canonical source |
|---|---|---|---|
| **trace** | One user turn plus the assistant reply, verbatim | SQLite | SQLite |
| **engram** | One atomic claim or event, with provenance | SQLite + vault markdown | vault |
| **core** | The curated, evidence-linked profile | SQLite + vault markdown | vault |

Engrams are never invented without evidence. A contradiction produces a question, not a
silent overwrite. Promotions, merges, retractions, and answers are reversible.

## Deployment options

### PostgreSQL retrieval storage

By default, embeddings use `vectors.db` and ranking votes use `feedback.db` in
`BRAIN_HOME`. Back up `feedback.db` separately; `brain backup` snapshots `index.db`.
To store vectors and votes in PostgreSQL, set `BRAIN_POSTGRES_URL` to a PostgreSQL
connection string in the server environment and use TLS for remote connections.
The database role needs permission to create and update `brain_vectors` and
`brain_feedback`. The namespace defaults to a hash of `BRAIN_HOME`; set a unique
`BRAIN_POSTGRES_NAMESPACE` for each independent vault. A namespace is not an access
control boundary. Switching stores rebuilds embeddings and starts a separate vote
history. Source records, FTS and the vault remain local. Treat embeddings as sensitive.

### Remote MCP with OAuth

`bun run brain serve` starts a stateless HTTP MCP resource server on **127.0.0.1:8787**
(`BRAIN_PORT` overrides the port). Configure an HTTPS reverse proxy for `/mcp` and
`/.well-known/oauth-protected-resource/mcp`. Configure an external authorization
server with an MCP client, authorization code + PKCE, and JWT access tokens:

| Variable | Required value |
| --- | --- |
| `BRAIN_RESOURCE` | Exact HTTPS audience, e.g. `https://memory.example.org/mcp` |
| `BRAIN_OAUTH_ISSUER` | Exact HTTPS issuer from the authorization server |
| `BRAIN_OAUTH_JWKS` | Trusted HTTPS signing key set URL for that issuer |
| `BRAIN_OAUTH_SUBJECT` | The single authorized account's exact `sub` |

Tokens need `typ=at+jwt`, RS256 or ES256, expiry, and space-separated `scope`.
Grant `brain:read` for the entire vault and additionally `brain:write` for adds
and feedback. The endpoint rejects cross-origin browser requests. Only enable it
behind a trusted TLS proxy with request limits and authorization-header redaction.
This command never provisions an identity provider or publishes a tunnel.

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

> [!IMPORTANT]
> LLM extraction sends trace content to the configured endpoint. Review your provider and data before running it.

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

## Project status

Schema v9 tracks changes to vector sources. Writable opens back up older databases before migration.

Working and verified on live data: OpenCode import/ingest, FTS search, vault
writes and reindex, manual engrams/threads/decisions, daemon + spool, rule and LLM
extraction, exact-claim consolidation, core seeding and promotion, question answering and
contradiction resolution, manual entities with aliases and reversible merges, MCP server,
systemd unit generation, drift canary, and backups.

Not implemented yet: automatic entity creation at bank time and soft-match candidates,
automatic core demotion, fuzzy consolidation, encrypted `age` export, and the OpenCode
plugin capture spike (deferred until it can run in a sandbox). See [`docs/plan/07-roadmap.md`](docs/plan/07-roadmap.md) for the
phase-by-phase state.

## Contributing and support

See [Contributing](CONTRIBUTING.md) for setup, tests and private security reporting.
Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). For reproducible bugs,
[open an issue](https://github.com/elxecutor/brain/issues) with synthetic examples.

### Development

```sh
bun test core          # core + CLI integration tests
bun run brain doctor   # schema, freshness, drift, warnings
```

The design documents in [`docs/plan/`](docs/plan/) are the source of truth for *what* and
*why*; code follows them. Style: TypeScript strict, ESM, double quotes, semicolons, 2-space
indent.

## License

MIT. See [LICENSE](LICENSE).
