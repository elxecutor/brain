# Retrieval results

See [method and limitations](method.md). `brain` and `gbrain` use keyword retrieval; `hybrid` is Brain with local vectors. `long` = LongMemEval-S and `loco` = LoCoMo.

All, any and first are counts of queries with all supporting records in the first five, at least one in the first five, and a supporting record at rank one, respectively.

| Test | Engine | Queries | All | Any | First | All % |
|---|---|---:|---:|---:|---:|---:|
| contradiction | brain | 200 | 200 | 200 | 0 | 100.00 |
| contradiction | gbrain | 200 | 200 | 200 | 0 | 100.00 |
| contradiction | hybrid | 200 | 200 | 200 | 54 | 100.00 |
| corrected | brain | 200 | 200 | 200 | 200 | 100.00 |
| corrected | gbrain | 200 | 200 | 200 | 200 | 100.00 |
| corrected | hybrid | 200 | 200 | 200 | 200 | 100.00 |
| loco | brain | 1533 | 618 | 750 | 414 | 40.31 |
| loco | gbrain | 1533 | 699 | 888 | 560 | 45.60 |
| loco | hybrid | 1533 | 697 | 863 | 436 | 45.47 |
| long | brain | 470 | 373 | 454 | 410 | 79.36 |
| long | gbrain | 470 | 311 | 440 | 385 | 66.17 |
| stress | brain | 200 | 200 | 200 | 200 | 100.00 |
| stress | gbrain | 200 | 200 | 200 | 200 | 100.00 |

## Paired evidence retrieval

- long, brain vs gbrain: 80 wins, 18 losses, 372 ties.
- loco, brain vs gbrain: 70 wins, 151 losses, 1312 ties.
- loco, hybrid vs gbrain: 127 wins, 129 losses, 1277 ties.

## Conflicting owners

| Test | Engine | Old owner first | Old owner anywhere in top five | Queries |
|---|---|---:|---:|---:|
| contradiction | brain | 200 | 200 | 200 |
| contradiction | gbrain | 200 | 200 | 200 |
| contradiction | hybrid | 146 | 200 | 200 |
| corrected | brain | 0 | 0 | 200 |
| corrected | gbrain | 0 | 0 | 200 |
| corrected | hybrid | 0 | 0 | 200 |

## Resource use by process

| Run | Init s | Load s | CPU s | Wall s | Peak MiB | First ms | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| contradiction brain | 0.06 | 0.06 | 1.41 | 1.36 | 49.54 | 39.91 | 6.00 | 7.75 |
| contradiction gbrain | 16.62 | 1.89 | 39.50 | 19.28 | 991.69 | 113.06 | 2.59 | 4.64 |
| contradiction hybrid | 0.04 | 0.04 | 45.32 | 13.60 | 175.20 | 10128.43 | 16.63 | 18.97 |
| corrected brain | 0.07 | 0.11 | 1.40 | 1.35 | 50.80 | 41.37 | 5.99 | 7.08 |
| corrected gbrain | 16.47 | 1.75 | 38.47 | 18.90 | 1026.22 | 98.76 | 2.15 | 4.36 |
| corrected hybrid | 0.04 | 0.07 | 30.93 | 9.28 | 180.63 | 5799.88 | 16.14 | 19.50 |
| loco brain | 0.04 | 1.74 | 20.76 | 20.64 | 69.57 | 46.59 | 11.16 | 21.24 |
| loco gbrain | 22.56 | 26.02 | 189.92 | 167.20 | 1726.27 | 810.47 | 78.26 | 138.92 |
| loco hybrid | 0.04 | 2.43 | 892.05 | 242.47 | 197.70 | 18194.71 | 28.86 | 41.42 |
| long brain | 0.04 | 81.94 | 92.05 | 103.34 | 79.12 | 41.71 | 18.18 | 66.22 |
| long gbrain | 18.05 | 558.16 | 633.07 | 608.12 | 2560.09 | 77.18 | 51.39 | 120.26 |
| stress brain | 0.04 | 18.61 | 61.16 | 61.85 | 88.96 | 253.96 | 217.81 | 247.46 |
| stress gbrain | 18.50 | 372.46 | 415.18 | 397.84 | 1251.15 | 2485.82 | 20.65 | 29.10 |
