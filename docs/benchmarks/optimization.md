# MCP and retrieval performance

Brain used the [same data and scoring](method.md) as the [recorded GBrain 0.60.768.0 run](results.md).
The five Brain keyword runs were sequential on schema v8. GBrain was not rerun.
These are single-machine observations on previously tuned workloads, not independent
answer-generation scores or end-to-end comparisons of the two MCP servers.

| Keyword workload | Brain p50 / p95 (ms) | GBrain p50 / p95 (ms) | Brain / GBrain peak MiB |
|---|---:|---:|---:|
| LongMemEval-S | 33.14 / 61.03 | 51.39 / 120.26 | 92 / 2560 |
| LoCoMo | 7.94 / 12.74 | 78.26 / 138.92 | 72 / 1726 |
| 100k identifiers | 1.08 / 1.78 | 20.65 / 29.10 | 90 / 1251 |
| Unmarked conflicts | 1.45 / 2.19 | 2.59 / 4.64 | 51 / 992 |
| Explicit corrections | 1.73 / 2.61 | 2.15 / 4.36 | 51 / 1026 |

All five keyword rank arrays matched the [previous Brain runs](retrieval-update.md).
Brain retrieved all supporting records in five results for 385/470 LongMemEval-S
questions and 748/1533 LoCoMo questions, versus 311 and 699 for GBrain.
Both ranked all 200 identifiers first and suppressed every explicitly corrected
claim. Both returned stale records in all unmarked top-five lists; Brain ranked
the newer record first in this insertion order. Neither incurred inference fees.

The separate Brain hybrid LoCoMo run used schema v7 before the graph migration,
four logical CPUs and local MiniLM. It retrieved 764 complete sets, down from
771 in the previous hybrid run, with the same 583 first-place hits. Its 15.47 s
first query includes indexing. CPU and wall time exceeded GBrain keyword search.
No GBrain hybrid comparison was performed. Run
`python3 scripts/benchmark-report.py docs/benchmarks/optimized` for full results.

## Brain-only diagnostics

- On the same 100,000 unlinked synthetic claims, median `neighbors` lookup
  dropped from 85.50 ms on schema v7 to 0.38 ms on v8. Each run used 5 warmups
  then 100 lookups, stepping through IDs by 911. This measures the cost of
  checking for edges, not traversing a dense graph.
- For 35 synthetic claims and one feedback vote, median in-process MCP handler
  time for `Atlas` (limit 5, vectors off, 20 warmups and 200 requests) went
  from 4.68 to 3.74 ms for search and 5.02 to 4.24 ms for context versus
  `129fd51`. This excludes process startup and transport.

## Schema v9 and hybrid follow-up

With 5,000 synthetic claims sharing the same text, median warm vector lookup
after an unrelated `UPDATE schema_meta SET value=value` fell from 21.34 ms
at `8a08ca0` to 7.30 ms (31 searches for `car wheels`, limit 3, four logical
CPUs). This isolates snapshot reuse; relevant writes still invalidate the index.

LoCoMo, local MiniLM, CPUs 4–7, 1,533 questions, evidence in the top five:

| Run | Complete | Any | First | Cold query | Wall | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [Batch 8](v9-batch8.json) | 769 | 966 | 583 | 11.72 s | 166.89 s | 228.25 |
| [Batch 4](v9-batch4.json) | 764 | 956 | 583 | 10.58 s | 146.79 s | 236.50 |

Kept eight for higher observed recall. It recovered five of seven lost
complete sets versus the 764 above, still two below the historical 771.
These are single runs on tuning data; timing and approximate rankings can vary.
The eight-item run preceded the transaction cache guard. Neither run measures
answer quality or compares against GBrain hybrid.

## MCP archive audit and local replay

`python3 scripts/audit-mcp.py /path/to/MCP-benchmark.zip` checks the supplied
ChatGPT archive (SHA-256 `2ac79606b21460f26779dbf62567cb2b78e13689a8aee662b4b8c9015da9d449`).
It reads JSON without executing downloaded code. All 892 stored successful tool
responses had the expected IDs. All 512 scored outputs matched their stored
rows, independently reconstructed query order, expected IDs and top-five labels.

| Archived mode | First / 128 | Top five / 128 | Median / p95 ms |
| --- | ---: | ---: | ---: |
| Brain `a91d87a` keyword | 72 | 104 | 0.36 / 0.70 |
| GBrain `6573587` keyword | 64 | 64 | 24.16 / 119.05 |
| Brain hybrid | 72 | 128 | 2.40 / 5.83 |
| GBrain hybrid | 128 | 128 | 166.17 / 370.14 |

These timings are recomputed from supplied samples. The archive lacks independent
timestamps, original databases and server logs needed to verify execution,
memory peaks or the reported stored-vector count. GBrain used an extra local
embedding service. Its hybrid responses lack match metadata, though the adapter
log records queries. The harness uses one sequential run per mode, repeats the
first query, and checks only a few protocol behaviors. GBrain was not rerun here.

### Brain replay

Run `BRAIN_MODEL_CACHE=/path/to/cache taskset -c 0-3 python3 scripts/audit-mcp.py`
from each checkout using the same script. Bun 1.4.5, local MiniLM, fresh homes,
64 records and 128 queries; 30 paired searches around searchable inserts
instead of the archive's ten. Sequential order: baseline, revised, revised, baseline.

| Version | Hybrid first | Top five | Warm median ms | Median after insert ms |
| --- | ---: | ---: | ---: | ---: |
| `a91d87a` | 72 | 128 | 11.67, 12.02 | 48.09, 45.95 |
| Revised | 128 | 128 | 11.88, 11.96 | 30.65, 28.91 |

Equal lexical scores now share a rank when vectors are available. For claims-only
appends, the index checks the old row prefix and searches up to 16 additional
parts before rebuilding. Edits, removals and reordered rows force a rebuild.
The prefix check remains linear; the optimization trades extra search work
for cheaper inserts. The synthetic set was used to tune ranking. A separate
LoCoMo run of the tie change retained 769 complete, 966 any and 583 first
out of 1,533, with five changed rank lists versus the saved batch-eight run.

## Larger stdio audit and Brain replay

`python3 scripts/audit-stdio.py /path/to/stdio-evidence.zip` verifies the
240 checksums and compares 13,824 scored request/reply pairs against the
question fixtures and recorded ranks. Archive SHA-256:
`b41bed26495b8c1fadc8cf98a6ff9c8a0382d8c6ce0e2fb0add8c44fcf8230e8`.
The reported recall and complete-set rates agreed. Archived default hybrid
recall was 67.73% for Brain and 65.21% for GBrain. This checks internal
consistency; GBrain was not independently rerun.

Local comparison: Bun 1.5.0, CPUs 0–3, same quantized MiniLM checksums,
one shared fixture database initialized with `addEngram` in `1000.json`
order. One warmup followed by all 512 questions via stdio `memory_search`,
default scope, limit 5, reranking off. Map returned engram IDs to fixture
keys. Recall is mean fraction of gold records retrieved per question.

| Hybrid metric | Local `bf0fffd` | Revised |
| --- | ---: | ---: |
| Recall@5 | 68.22% | 77.98% |
| Complete@5 | 326/512 | 378/512 |
| Long passage first | 0/26 | 26/26 |
| Both linked records in five | 0/26 | 26/26 |
| Current correction first | 0/26 | 26/26 |
| Obsolete evidence in five | 26/26 | 26/26 |
| Complete conversation evidence | 222/356 | 222/356 |
| Warm median | 34.67 ms | 36.43 ms |

The synthetic templates informed the heuristics. These gains need independent
validation on other phrasing. Name matching requires a unique explicit bridge;
textual corrections change order only. Local results differ from the archive,
so compare within the local pair. No cold-start improvement was measured.

On separate copies of the warm database, searching the same query immediately
after each of 20 single claim inserts yielded median 1,080 ms versus 82 ms;
insert 17 took 1,017 ms versus 88 ms. Default search now reuses the base index
when both claims and traces grow, compacting only the additions. The parent
check remains linear, and removals, edits or more than 512 accumulated new
parents still require a rebuild.

## Paraphrase and correction replay

`heldout-MCP.zip` (SHA-256 `b7d3518054d022a249450306a5d1294c372dc13c167320d2517036ddbd623536`):
the manifest matched, and all 240 scored requests and reply ID lists agreed
with the fixture and event log. Recomputed Recall@5 was 70.83% for Brain
and 49.17% for GBrain. Only Brain was rerun locally.

Using `240.json` in the same local stdio procedure above, one run per version:

| Default hybrid | `735dcae` | Revised |
| --- | ---: | ---: |
| Evidence Recall@1 | 44.58% | 70.00% |
| Complete@5 | 74/120 | 120/120 |
| Long passage in five | 0/24 | 24/24 |
| Both linked records in five | 2/24 | 24/24 |
| Obsolete record in five | 24/24 | 0/24 |
| Warm median | 28.50 ms | 28.52 ms |
| First search with empty vector cache | 16.56 s | 11.88 s |
| Cached vectors | 531 | 288 |

One-sided traces now share identical claim embeddings. The earlier 1,000-record
fixture returned 380/512 complete sets (previously 378) and zero obsolete hits
on the 26 current-state probes. These are tuning results. The smaller fixture
repeats five question templates and its conversation controls still scored
0/24 at rank one. The fallback requires a distinctive capitalized name, and
current-state filtering requires an explicit reference to an earlier document.
Neither rule establishes general reasoning or contradiction resolution.

## Reef replay

Verified the `reef-MCP.zip` manifest and matched all 240 scored queries and
result lists against the two servers' archived stdio traffic. Recomputed
Recall@5 was 60% for Brain and 75% for GBrain. GBrain was not rerun locally.

Local Brain replay: same procedure as above, `200.json`, 200 records and
120 questions. Sequential runs on CPUs 0–3 with populated vector caches:

| Default hybrid | `d19ee5b` | Revised |
| --- | ---: | ---: |
| Evidence Recall@1 | 30.83% | 90.83% |
| Complete@5 | 62/120 | 120/120 |
| Historical rule first | 0/20 | 20/20 |
| Current rule first | 0/20 | 20/20 |
| Unrelated valid rule first | 20/20 | 20/20 |
| Obsolete rule in five for current queries | 20/20 | 0/20 |
| Long passage first | 0/20 | 20/20 |
| Both linked records in five | 0/20 | 20/20 |
| Conversation first | 7/20 | 19/20 |
| Warm median | 33.90 ms | 35.31 ms |

The earlier 240- and 1,000-record fixtures retained 120/120 and 380/512
complete sets respectively. These are tuning results. The six categories
repeat similar structures. Date selection requires explicit effective and
replacement years; code linking requires two distinct records with a shared
identifier and complementary terms. Ambiguous cases fall back to ordinary
ranking. Neither operation changes the underlying memories.

## Dialogue replay

Verified the `dialogue-MCP.zip` manifest and checked the 220 scored requests
and returned IDs against the two archived stdio streams. Recomputed Recall@5
was 81.82% for Brain and 85.45% for GBrain. Only Brain was rerun locally.

Local default hybrid replay using the same procedure with `153.json`, one
warmup and 110 scored queries (60 selected LoCoMo questions and 50 synthetic):

| Metric | `4041505` | Revised |
| --- | ---: | ---: |
| Evidence Recall@1 | 56.82% | 70.45% |
| Evidence Recall@5 | 81.82% | 89.09% |
| Complete@5 | 86/110 | 95/110 |
| Long passage first / in five | 0/10, 6/10 | 7/10, 10/10 |
| Historical answer first | 7/10 | 10/10 |
| Current answer first | 7/10 | 10/10 |
| Obsolete evidence in five for current questions | 10/10 | 0/10 |
| Unaffected rule in five | 10/10 | 10/10 |
| Both conversational records in five | 5/15 | 6/15 |
| Warm median | 26.17 ms | 27.56 ms |

The 200-, 240- and 1,000-record replays returned 120/120, 120/120 and
381/512 complete sets respectively. The ranking changes use local term
coverage in vector passages, speaker attribution and explicit replacement
language. All four fixtures informed tuning. This is a regression check;
it cannot establish performance on unseen conversations or cold startup.

### Supporting conversation turns

The follow-up uses the same four fixtures and local stdio procedure. When
the first hit is a named speaker's own turn, Brain can add one more turn
from that speaker using shared terms outside the question. The lookup
considers at most 40 claims and skips ambiguous ties and duration queries.

Against `48cf4b5`, complete two-hop evidence rose from 6/15 to 9/15.
Dialogue Recall@5 rose from 89.09% to 90.45%, with 98/110 complete sets
versus 95/110 and unchanged Recall@1 (70.45%). Warm median was 28.14 ms
versus 27.56 ms in the previous run. The other fixtures retained 120/120,
120/120 and 381/512 complete sets. This remains a tuning comparison.
Shared vocabulary does not prove that two statements refer to the same
event, and the lookup does not infer aliases or missing speaker names.

## Turns replay

Checked the `turns-MCP.zip` checksums and 208 scored stdio exchanges. Archived
Recall@5 was 84.62% for Brain and 76.44% for GBrain. The local `1ea5373`
replay differed by half a record of fractional recall (84.13%). Only Brain
was replayed. Same four-core procedure, 226 records, 104 questions:

| Metric | Local `1ea5373` | Revised |
| --- | ---: | ---: |
| Recall@1 | 49.52% | 54.33% |
| Recall@5 | 84.13% | 94.71% |
| Complete@5 | 83/104 | 97/104 |
| Long source first / in five | 4/12, 4/12 | 4/12, 12/12 |
| Cross-speaker complete | 6/12 | 12/12 |
| Current queries with obsolete evidence | 12/12 | 0/12 |
| Still-valid sibling in five | 12/12 | 12/12 |
| Published conversation complete | 25/32 | 25/32 |
| Warm median | 40.05 ms | 40.12 ms |

With embeddings cached, first search took 2.41 s on the baseline, 2.40 s
rebuilding a deliberately corrupted graph and 2.20 s reusing it. Verified
the graph was replaced once and reused on restart. Single runs cannot
establish a startup speedup. Model loading still dominates small workloads.
Dialogue, Reef, the 240-record and 1,000-record replays retained 98/110,
120/120, 120/120 and 381/512 complete sets. All five informed tuning.
Repeated terms can link unrelated passages, and dated topic matching
requires consistent headings. Unseen performance remains unverified.
