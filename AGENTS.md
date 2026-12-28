# AGENTS.md

## brain — local-first agent memory

Keep MCP as the primary agent interface and preserve local vector retrieval alongside FTS.
Brain uses a three-tier memory ladder:
`trace` → `engram` → `core`. The design in `docs/plan/` is the source of truth for what and
why; this file covers how to work in the code.

### Layout

- `core/src/` — schema, vault, spool, memory, entities, extraction, search, questions, daemon helpers
- `cli/src/main.ts` — every CLI command
- `cli/src/braind.ts` — single-writer daemon (unix socket + HTTP)
- `cli/src/mcp.ts` — stdio JSON-RPC MCP server
- `core/src/*.test.ts` — unit and CLI integration tests
- `docs/plan/` — architecture, data model, pipelines, roadmap, capture status

### Commands

- Test: `bun test core`
- Single test: `bun test core/src/questions.test.ts`
- Run CLI: `bun run cli/src/main.ts <command>`
- Typecheck: `bunx tsc --noEmit` (no dedicated build step; Bun runs TypeScript)
- Format: follow the existing style; no formatter is enforced

### Invariants

1. **Trace is canonical in SQLite.** The vault is canonical for the curated layer
   (`engram`, `core_entry`, `thread`, `decision`). Never rebuild `trace` from the vault.
2. **Vault-first writes.** Atomic file replace + fsync, then the index, then a batched git
   commit. The vault may be ahead; the index must never be ahead. `brain reindex` repairs.
3. **Every engram has evidence.** Manual claims create a manual evidence trace. Extraction
   records the source trace. Do not add a write path that skips evidence.
4. **Contradictions are questions, not overwrites.** `resolveQuestion` activates the winner
   and supersedes the loser; it never deletes history.
5. **No pronoun or anaphora guessing.** Only explicit text is extracted.
6. **Single writer.** All writes go through `braind` while it is running. CLI and MCP fall
   back to direct vault-first writes only when the daemon is down.
7. **Entity identity is vault-canonical; mentions are derived.** Merges set `merged_into`
   and move no rows, so unmerge is exact. `reindex` upserts entity identity before engrams
   and preserves mention counters.
8. **Schema migrations are numbered and transactional.** Read-only opens allow older
   schemas; writable opens back up before migrating. `SCHEMA_VERSION` is in
   `core/src/schema.ts`.
8. **Spool records are fsynced before applying** and replay is idempotent. Malformed files
   are retained and reported, never deleted.

### Adding a CLI command

- Add a `case` in the switch at the bottom of `cli/src/main.ts`.
- Parse flags with `flag()`, `has()`, and `positionals()`.
- If a flag takes a value, add it to `VALUE_FLAGS`; otherwise its value will be treated as a
  positional argument.
- Print human output by default; use `jsonOut(value)` and return for `--json`.
- Open `openRead()` for reads, `openBrain()` for writes, and `initVault()` before a
  vault-first write.
- Add a test under `core/src/`.

### Storage and environment

- `BRAIN_HOME` defaults to `~/.brain`.
- `BRAIN_SOURCE_DB` / `BRAIN_SOURCE_KEY` override the OpenCode source for daemon ingest.
- `BRAIN_INGEST_EVERY_SECONDS` enables scheduled ingest in `braind`.
- Extraction uses `OPENAI_BASE_URL` / `OPENAI_API_KEY` or `BRAIN_EXTRACT_*`.
- Tests use `/tmp/opencode/...` scratch directories.
