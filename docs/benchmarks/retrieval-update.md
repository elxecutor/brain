# Retrieval replacement: measured changes

Compared with [the previous run](results.md) on the [same fixtures](method.md).
Both keyword engines were measured without paid services. GBrain results are from the
earlier 0.60.768.0 run. We used these datasets to tune the replacement, so these
numbers describe the observed workloads, not a held-out evaluation.

| Workload | Original Brain | Revised Brain | GBrain keyword |
|---|---:|---:|---:|
| LongMemEval-S keyword, all evidence in five | 373/470 | 385/470 | 311/470 |
| LongMemEval-S keyword, supporting first | 410/470 | 414/470 | 385/470 |
| LoCoMo keyword, all evidence in five | 618/1533 | 748/1533 | 699/1533 |
| LoCoMo hybrid, all evidence in five | 697/1533 | 771/1533 | 699/1533 |
| LoCoMo hybrid, supporting first | 436/1533 | 583/1533 | 560/1533 |
| 100k keyword lookups, correct first | 200/200 | 200/200 | 200/200 |
| 100k median query time | 217.81 ms | 1.54 ms | 20.65 ms |
| 100k p95 query time | 247.46 ms | 2.33 ms | 29.10 ms |
| 100k peak process RSS | 88.96 MiB | 88.96 MiB | 1251.15 MiB |

Resolving indexed names before joining claims removed the scan over every active
claim for unmatched aliases. A partial index covers active object references.
Keyword fallback discounts English function words and favors matches covering
more query terms. Strong lexical results receive more weight in vector fusion.
The first hybrid LoCoMo query still took 19.25 seconds including local indexing.
Keyword ranking of long sessions now costs more CPU time on the measured run;
coverage scoring examines the returned text. Some runs overlapped with other jobs.

For the 200 unmarked conflicts, newer statements ranked first for all 200 in both
revised modes. The older statement still appeared in all 200 top-five lists. Newer
records win text ties, which fits this fixture's insertion order; it does not prove
the newer claim is true. With explicit supersession, no obsolete results appeared.

Run `python3 scripts/benchmark-report.py docs/benchmarks/revised` to inspect revised
rank counts and resource use. No GBrain vector run or full hybrid LongMemEval-S
comparison was performed.
