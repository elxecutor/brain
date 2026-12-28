# v0.0.2

Long memories are now indexed as overlapping passages using the local embedding model's tokenizer. Search can return the relevant passage near the end of a record and still cite the original evidence.

- Respect paragraphs, headings, rules, lists and fenced code when splitting text.
- Merge consecutive vector hits without repeating shared text. Set `BRAIN_CHUNK_CONTEXT=1` for a neighboring passage on either side.
- Keep derived passage metadata in `chunks.db`. Original traces and vault files stay unchanged.

## Upgrade from v0.0.1

From the repository root with Bun installed, use the same `BRAIN_HOME` and model settings as your clients:

```sh
git fetch --tags
git switch --detach v0.0.2
bun install --frozen-lockfile
bun scripts/re-chunk.mjs
```

Restart MCP clients after rebuilding. Existing cached windows remain usable until migration. First-time indexing may download the embedding model and take time on large archives.

This change applies to the current CLI and MCP server. Import legacy plugin shards before rebuilding.

[Passage settings](https://github.com/elxecutor/brain/blob/v0.0.2/README.md#passage-indexing) · [Changes since v0.0.1](https://github.com/elxecutor/brain/compare/v0.0.1...v0.0.2)
