# Contributing to Brain

Bug reports, documentation fixes, tests and code changes are welcome. Please follow
the [Code of Conduct](CODE_OF_CONDUCT.md).

## Set up a checkout

Fork [elxecutor/brain](https://github.com/elxecutor/brain), clone your fork and
create a branch from `main`. Use Git and [Bun](https://bun.sh/) in a Unix shell.
From the repository root:

```sh
bun install --frozen-lockfile
bun test core
```

Try CLI changes in a separate shell with an isolated database:

```sh
export BRAIN_HOME="$(mktemp -d)"
bun run brain init
bun run brain add "Atlas uses SQLite for local storage"
BRAIN_VECTORS=off bun run brain search Atlas
```

> [!WARNING]
> `BRAIN_HOME` changes the destination. Import commands can still read real
> conversation history. Use synthetic fixtures and keep private data out of Git.

## Where to work

| Area | Location | Verification |
| --- | --- | --- |
| Storage, extraction and retrieval | `core/src/` | `bun test core` |
| CLI, daemon and MCP | `cli/src/` | `bun test core/src/daemon.test.ts core/src/mcp.test.ts` |
| Client hooks | `adapters/` | `bun scripts/client-smoke.ts` with both clients installed |
| Retrieval evaluation | `scripts/benchmark*` | [Benchmark methodology](docs/benchmarks/method.md) |
| Original OpenCode plugin | `plugin/` | [Plugin workflow](#legacy-plugin) |

Keep core tests beside the implementation in `*.test.ts`. Cover the behavior
before changing it, including failure cases. Use temporary homes and deterministic
embeddings. The model integration test uses `BRAIN_MODEL_CACHE`; the PostgreSQL
test uses `BRAIN_TEST_POSTGRES_URL`. Use a dedicated test database and report skips.

## Storage and compatibility

- Keep MCP and local vector retrieval working alongside full-text search.
- SQLite owns the original traces. Write curated Markdown atomically before
  updating its index. A reindex must preserve traces.
- Link each claim to evidence. Surface contradictions for review and preserve history.
- Route writes through `braind` when running. Keep spool replay idempotent.
- Add numbered, transactional schema migrations and test upgrades from older
  databases, including backup and read-only access.

See [AGENTS.md](AGENTS.md) for repository conventions and the
[design notes](docs/plan/) for the reasoning behind them.

## Legacy plugin

Only changes to `plugin/` require this separate npm workflow. Use a recent
Node.js 22 release (22.24 was tested). Build first because the Vitest suite in
`scripts/` imports compiled files from `plugin/dist/`.

```sh
cd plugin
npm ci
npm run build
npm run typecheck
npm test
npm run lint
```

## Pull requests

1. Discuss large changes in an issue first. Describe the problem and a concrete example.
2. Keep the diff focused. Follow the surrounding TypeScript style and use explicit
   `.js` extensions for relative imports.
3. Update documentation for changed commands or defaults. Include migration steps
   for stored data and before/after results for ranking changes.
4. Explain what changed, why, and which checks passed, failed or were skipped.

## Bugs and security

[Report bugs](https://github.com/elxecutor/brain/issues) with your OS, runtime
version, minimal reproduction, expected outcome and actual output. Redact paths,
credentials, conversation text and personal details.

> [!IMPORTANT]
> Report security vulnerabilities privately to <oloyedeelijah23@gmail.com>.
> Keep sensitive details out of public issues and pull requests.
