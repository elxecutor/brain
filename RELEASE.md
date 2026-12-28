# Brain v1.0.0

Brain gives agents local memory through MCP and a Bun CLI. Search claims and conversation history, inspect the evidence behind each claim, and review corrections in a Git-backed Markdown vault.

## Highlights

- Hybrid retrieval combines SQLite full-text search, local embeddings and indexed entity aliases.
- Eight MCP tools cover search, context, reading, threads, entities, writes, feedback and graph traversal.
- OpenCode import, incremental ingestion and daemon spool replay support ongoing capture.
- Explicit corrections preserve earlier claims for historical review.

## Install from source

Install Git and Bun (tested with 1.4.5), then run:

```sh
git clone --branch v1.0.0 --depth 1 https://github.com/elxecutor/brain.git
cd brain
bun install --frozen-lockfile
bun run brain init
bun run brain mcp-config
```

The last command previews the OpenCode configuration. First use of vector search downloads a model. Set `BRAIN_VECTORS=off` for keyword-only search.

## Upgrading

Stop any running `braind` and back up your Brain home before switching versions. Writable opens back up older SQLite databases before migrating to schema v7. The legacy plugin has a separate migration path; preview each shard with `bun run brain import plugin --db PATH --dry-run`.

[Setup and privacy guidance](https://github.com/elxecutor/brain/blob/v1.0.0/README.md) · [Retrieval measurements and limitations](https://github.com/elxecutor/brain/blob/v1.0.0/docs/benchmarks/retrieval-update.md)
