# Comparing local retrieval in Brain and GBrain

This measures **evidence retrieval**, not whether a language model can answer correctly. It is a custom test on public data, not an official LongMemEval or LoCoMo leaderboard submission. The unit of comparison is one ranked record. Text, order, corpus boundaries, questions, and result limits are the same for both engines.

## Reproduction

Use Bun 1.4.5, Brain `edde37c`, Python 3, and the Bun source distribution of GBrain `0.60.768.0`. Install the repository dependencies with `bun install --frozen-lockfile`. Use a fresh, private working directory on disk. The GBrain adapter imports that release's internal PGlite engine; another version may have different schema or search semantics.

```sh
export GBRAIN_SRC="$(dirname "$(realpath "$(command -v gbrain)")")"
work=$(mktemp -d "$HOME/.cache/brain-bench-XXXXXX")
curl -fL https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json -o "$work/long.json"
curl -fL https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json -o "$work/loco.json"
python3 scripts/benchmark-data.py "$work" "$work"
for engine in brain gbrain; do
  for suite in contradiction corrected loco long; do
    bun scripts/benchmark.ts "$engine" "$suite" "$work"
  done
done
bun scripts/benchmark.ts brain stress "$work"
PGLITE_DISK=1 bun scripts/benchmark.ts gbrain stress "$work"
taskset -c 4-7 bun scripts/benchmark.ts hybrid contradiction "$work"
taskset -c 4-7 bun scripts/benchmark.ts hybrid corrected "$work"
taskset -c 4-7 bun scripts/benchmark.ts hybrid loco "$work"
python3 scripts/benchmark-report.py "$work"
```

For memory-limited machines, `SKIP_GROUPS=0 MAX_GROUPS=25` processes a slice of the dataset. Increment the offset by 25 until all groups are covered. Keep one set of non-overlapping files per run. The reporting script checks contiguous group offsets and reconstructs aggregate retrieval counts. Use the JSON results to compute additional metrics. Keep the raw conversations out of Git.

Input SHA-256:

- `long.json`: `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`
- `loco.json`: `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`

## Inputs and metrics

- [LongMemEval-S cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned): 470 answerable questions, each tested against its own session history. A session is one record with role-prefixed turns. Map `answer_session_ids` to local numeric positions and hide the original IDs. Exclude 30 abstention cases because there is no supporting answer to retrieve. Three questions have more than five required sessions.
- [LoCoMo](https://github.com/snap-research/locomo/blob/main/data/locomo10.json): 10 histories, 5,882 speaker-prefixed turns. Of 1,986 questions, exclude 446 adversarial category 5 questions and seven with missing or unresolvable evidence. Parse `D<number>:<number>` references and count distinct supporting turns. Twenty-two questions need more than five turns.
- **All@5**: every labeled supporting record appears in the top five. This is impossible for questions needing more than five distinct records; they stay in the denominator. **Any@5**: at least one supporting record appears. **First**: the top result is supporting evidence. Counts are per question. No dates from external metadata, photos, synthetic summaries, generated answers, paid inference, or LLM judges.
- **Contradictions**: 200 unique assets with two conflicting owner statements each, older record inserted first. In the unmarked run, both records remain visible. In the corrected run, the benchmark explicitly supplies the correction: Brain has a supersession link, GBrain has a soft-deleted stale page. This tests stale-result suppression and ranking, not automatic contradiction detection. Fixed insertion order can favor an engine's tie-breaking rule.
- **Stress**: one corpus of 100,000 short asset records and 200 deterministic unique identifier lookups. This does not measure semantic search over 100,000 vectors, concurrent writers, or end-to-end agent latency.

## Engine settings and caveats

`brain` runs the real `hybridSearch` in engram mode with vectors disabled. `gbrain` runs the installed engine's `searchKeyword` with `orFallback: true`. `hybrid` enables Brain's local quantized MiniLM and USearch. The reranker is off. The full LongMemEval-S corpus would require 368,464 overlapping windows for Brain before cache reuse; the full matched comparison uses keyword retrieval. GBrain's paid embedding and reranking stack is outside this comparison.

The loader inserts SQL fixtures into isolated databases to avoid the cost and side effects of native capture, extraction, vault writes and model calls. Brain stores active claims without manufactured evidence rows. GBrain stores one note and one text chunk per record with its text projection marked current. Both engines build native full-text indexes. The fixture loader does not benchmark production ingestion.

The timer surrounds retrieval calls. `load` includes clearing the preceding history and writing fixtures. First-query latency includes lazy model startup and indexing for hybrid runs. CPU is user plus system process time, and peak RSS is the process high-water mark on Linux. Some processes overlapped on a shared 8-thread Intel i5-8350U machine with 7.6 GiB RAM and swap. Timings are diagnostic, not controlled throughput comparisons. No inference API fees were incurred. Hardware, power, and network costs are unpriced.

The first GBrain stress attempt used in-memory PGlite and was killed with exit 137 during a period of memory pressure. The reported 100k results are separate, successful disk-backed runs for both engines. The `disk` flag in the raw JSON controls PGlite only. Smaller GBrain runs used its in-memory benchmark database. The `taskset` setting for hybrid runs limits CPU affinity to four logical processors. Change it if those processors are unavailable.

The [results](results.md) can be regenerated from the rank arrays alone with `python3 scripts/benchmark-report.py docs/benchmarks/runs`. Each array records the one-based rank of each supporting record or zero for a miss. The raw queries and answers are omitted.
