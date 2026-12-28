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
