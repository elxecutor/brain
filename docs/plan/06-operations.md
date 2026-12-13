# 06 — Operations

## Layout

```
~/.brain/
  index.db                 SQLite, WAL, single writer (braind)
  index.db-wal
  braind.sock
  braind.pid
  braind.lock
  config.jsonc             optional; defaults live in code
  spool/
    2026-12-06.jsonl       write-ahead capture, replayed on start
  cache/
    briefing.md            last assembled briefing, used when degraded
  vault/
    core/
      profile.md           identity, roles, education, goals
      experience.md         roles, achievements, quantified results
      grants.md            applications, outcomes, cycles
      skills.md
      constraints.md       negative space, hard limits, preferences
      relationships.md     key people and organisations
      patterns.md          inferred behavioural patterns (phase 8)
      traits.md            inferred traits (phase 8)
      open-questions.md    unresolved facts
      changelog.md         every core change, newest first
    engrams/
      2026/12/eng_01J....md
    entities/
      person/deborah-fashida.md
      org/aess.md
    threads/
      siwes-1-report.md
      scholarships.md
    decisions/
      dec_01J....md
    traces/
      2026-12-06/
        ses_....md          append-only, one section per turn
    meta/
      export.json          vault format version, counts, last export
  logs/
    braind.log
    extract.log
```

Storage split (decided 2026-12-07):

- **Trace and source** are high-volume and append-only. SQLite is canonical; the vault gets
  a daily markdown export for reading. `reindex` never rebuilds trace from that export.
- **Core, thread, decision, artifact, entity, alias, engram** are low-volume and
  human-meaningful. Markdown is canonical; SQLite is the index. `reindex` rebuilds these
  from the vault.
- **Mentions, evidence spans, FTS** are derived deterministically from trace and curated
  records. They are rebuildable; they are not canonical anywhere.
- If a table cannot be rebuilt from its canonical source, its data is in the wrong place.

### Durability contract

"Vault is canonical" is only true if the file is durable before the change is acknowledged.
The order is fixed and applies to every curated write:

1. Write `file.tmp` in the target directory.
2. `fsync(file.tmp)`, `rename(file.tmp, file)`, `fsync(directory)`.
3. Update `index.db` in one transaction.
4. Return success. `git commit` is batched and may lag; the commit is not the durability
   boundary, the renamed file is.

A crash between 2 and 3 leaves the vault ahead; `reindex` repairs the index. A crash before
2 leaves nothing acknowledged. There is no ordering in which the index claims a curated fact
the vault never received.

**Trace is different.** It is written to the spool first and flushed by the daemon, so its
acknowledgement boundary is the spool `fsync`. That is why trace is SQLite-canonical and
exported daily rather than written to markdown per turn.

### Corruption and recovery

- **Recovery point objective:** one spool flush for trace, zero acknowledged writes for the
  curated layer.
- **Backup:** `brain backup --out <path>` uses SQLite `VACUUM INTO`, which is consistent
  with WAL and produces a single file. Run daily; keep 7.
- **Restore trace:** stop `braind`, replace `index.db` with the backup, start. The spool, if
  non-empty, replays on top.
- **Restore curated:** restore the vault (git), then `brain reindex`. Never restore the
  curated layer *from a database backup alone* and never restore trace from the vault.
- **Verification:** `brain doctor --deep` runs `PRAGMA quick_check`, compares trace and FTS
  row counts, checks evidence targets, and reports the last backup age. A backup that has
  never been restored is not a backup; the drill in 07 (A6) proves it.

## File formats

Every markdown file starts with YAML frontmatter:

```yaml
---
id: ent_01J8Z...
type: person
name: Deborah Fashida
aliases: [D. Fashidah, Deb Fashida]
status: active
first_seen: 2026-10-02
last_seen: 2026-12-12
---
```

Body sections are conventional, not parsed structurally: `## Summary`, `## Evidence`,
`## Timeline`, `## Notes`. The parser reads frontmatter for data and the body for display.

Trace files use headings per turn:

```md
## 2026-12-06T21:14:03Z · user · tokenharbor/deepseek-v4.1-flash:free

<user text>

### assistant

<assistant text>
```

## Git

- `~/.brain/vault` is a git repository.
- Commit cadence: **batched**, on `brain sync`, on idle (minimum 15 minutes between
  commits), and before any destructive operation. Never per turn.
- Commit message format:
  ```
  vault: 42 traces, 3 engrams, 1 core update

  - trace: 2026-12-06 (42 turns)
  - engram: +3
  - core: scholarships.next_action updated
  ```
- `.gitignore`: `index.db*`, `spool/`, `logs/`, `cache/`.
- The repository is local-only by default. No remote.

## Encryption and sharing

Nothing leaves the machine unless explicitly exported.

**Export** (`brain export`):

1. Assemble a bundle: `manifest.json` + `vault/` + optional `index.db`.
2. Tar it, then encrypt with `age`:
   - default: `age -r <recipient>` (public-key) when a recipient is configured;
   - fallback: `age -p` (passphrase, interactive).
3. Write `brain-export-YYYY-MM-DD.tar.age` and print the SHA-256.
4. Never write an unencrypted bundle to disk; stream through `tar | age`.

**Import** (`brain import <file>`): decrypt (`age -d`), verify manifest version, then
reindex. Imported rows are marked `origin: imported` and never auto-consolidated.

`age` is not installed on this machine as of 2026-12-06. It is a phase-5 prerequisite:
`sudo pacman -S age`. Until then, export is disabled with a clear error, not a plaintext
fallback.

## CLI

```
brain init                     create ~/.brain, vault skeleton, git repo
brain start | stop | status    daemon lifecycle
brain doctor                   health, freshness, queue depth, degraded state

brain add "text"               manual capture (MCP/CLI parity)
brain context [--session-start] print the injected context
brain search <query>           engram search (FTS)
brain search --kind trace      trace search, paginated
brain read <id>                full record
brain timeline <entity>        chronological mentions and engrams

brain entity list|show|merge|unmerge|alias
brain review                   batch candidates and questions
brain thread list|show|new|close|reopen|link
brain decision list|add|reverse
brain core show|sync|diff|release-backfill

brain extract [--limit N]      run extraction manually
brain consolidate [--dry-run]  run consolidation manually
brain reindex                  rebuild index.db from vault
brain sync                     commit vault
brain export [--recipient]     encrypted bundle
brain import <file>
brain forget <id> [--hard] [--with-traces]
brain stats                    counts by tier, sizes, last activity
```

Every command supports `--json` for scripting and for adapters.

## Configuration

`~/.brain/config.jsonc`, all fields optional.

```jsonc
{
  "storage": { "path": "~/.brain" },

  "models": {
    "extract": ["deepseek-v4.1-flash:free", "gpt-6-luna-fast", "mimo-v2.6-flash:free"],
    "consolidate": ["gpt-6-luna", "gpt-6-luna-fast", "deepseek-v4.1-flash:free"],
    "timeoutSeconds": 90,
    "maxRetries": 2
  },

  "consolidation": {
    "auto": false,
    "minNewEngrams": 20,
    "maxAgeHours": 24,
    "idleMinutes": 5,
    "maxPerDay": 1,
    "coreBudget": 150
  },

  "retrieval": {
    "core": true,
    "engramK": 10,
    "entityCards": 5,
    "turnBudgetTokens": 2000,
    "sessionStartBudgetTokens": 3500
  },

  "aliases": { "policy": "ask" },        // ask | strict | auto

  "questions": { "maxPerSession": 3, "inlinePerSession": 1 },

  "entities": { "fuzzyDistance": 1, "minFuzzyLength": 12 },

  "embeddings": { "enabled": false, "model": null },

  "vault": { "git": true, "commitIntervalMinutes": 15 },

  "daemon": { "socket": "~/.brain/braind.sock", "autostart": true }
}
```

## Install and registration

1. `brain init` creates the tree and the vault repo.
2. OpenCode: add the plugin to `~/.config/opencode/opencode.json`:
   ```jsonc
   { "plugin": ["/home/xpektra/dev/brain/plugin"] }
   ```
3. MCP hosts: register `braind mcp` as a stdio server.
4. The plugin's `config` hook can inject the memory instruction block; for MCP-only hosts,
   append it to the host's instruction file (the same mechanism gbrain used, retired when
   gbrain is retired).

## Upgrading

1. `braind stop` (drains the queue, checkpoints WAL).
2. `git pull` (or merge `upstream/main`), rebuild.
3. `brain migrate` applies forward-only schema migrations.
4. `braind start`.
5. `brain doctor` verifies counts and freshness.

Downgrade is not supported; the vault stays readable by the previous version for one
release, which is the real escape hatch.

## Backup and restore

- **Backup:** the vault git repo plus a `VACUUM INTO` snapshot of `index.db`. A backup is
  `git bundle` + `brain backup --out`. Keep 7 daily.
- **Restore:** copy the tree, restore the database snapshot, `brain reindex` for the curated
  tables, `braind start`. The spool replays if it survived.
- **Verification:** `brain doctor --deep` re-runs `reindex` into a temporary database and
  compares content hashes, not just row counts. This is also the vault-sufficiency test.

## Doctor

One screen, always actionable:

```
brain doctor

daemon        running (pid 41233, up 3d 4h)
database      ok, schema v1, 412 MB, wal 8 MB
vault         clean (last commit 4h ago)
freshness     last trace 12m ago · last consolidation 2d ago
queue         3 pending (extract), 0 failed, 0 dead
degraded      none

counts        traces 11,917 · engrams 1,204 · core 96 · entities 318 · threads 5
              decisions 14 · questions 2 open
retrieval     p95 41 ms (7d), 0 queries with 0 results (7d)
coverage      traces extracted 71% · engrams cited 88% · core with evidence 100%

warnings
- 412 traces pending extraction (free-tier rate limit)
- 2 entity candidates pending review
```

`--json` for scripts. Exit code 1 if any warning is actionable, so a cron can page.

## Migration from gbrain

Optional, phase 6, and only for specific high-value facts.

1. Stop `gbrain serve` to release the PGLite lock (PID recorded on 2026-12-06; the lock is
   why the CLI was unusable).
2. Export with the gbrain CLI or a read-only PGLite client.
3. Import as `origin: imported` traces, tagged `source.kind: gbrain`.
4. Never auto-consolidate imported rows.
5. Known facts already recorded (e.g. `people/imran-ogungbayi-achievements`, ids 52/53) are
   covered by the same import.

gbrain is then removed from `opencode.json` and the `AGENTS.md` brain-first block is
replaced with the brain instruction block.

## Repository conventions

- Fork: `origin` = `https://github.com/Xpektra7/brain.git`,
  `upstream` = `https://github.com/elxecutor/brain.git`.
- Sync with upstream by merging, not rebasing, so the fork's history stays auditable.
- Keep `LICENSE` (MIT) and the upstream `README` attribution.
- The existing repo convention "no comments in source code" is preserved in `plugin/`;
  new packages may document exported types instead of inline comments.
- `docs/plan/` is the design record. Changes to locked decisions require updating this
  directory in the same commit as the code that depends on them.
