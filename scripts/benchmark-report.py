import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
runs = {}
for file in sorted(root.glob("*-*.json")):
    data = json.loads(file.read_text())
    if "stats" not in data:
        continue
    stats = data["stats"]
    key = stats["suite"], stats["system"]
    runs.setdefault(key, []).append(data)

print("# Retrieval results\n")
print("See [method and limitations](method.md). `brain` and `gbrain` use keyword retrieval;"
      " `hybrid` is Brain with local vectors. `long` = LongMemEval-S and `loco` = LoCoMo.\n")
print("All, any and first are counts of queries with all supporting records in the first five,"
      " at least one in the first five, and a supporting record at rank one, respectively.\n")
print("| Test | Engine | Queries | All | Any | First | All % |")
print("|---|---|---:|---:|---:|---:|---:|")
details = {}
for key, parts in sorted(runs.items()):
    offset = 0
    ranks = []
    for part in sorted(parts, key=lambda x: x["stats"].get("skip", 0)):
        stats = part["stats"]
        assert stats.get("skip", 0) == offset, key
        offset += stats["groups"]
        assert len(part["detail"]) == stats["queries"]
        assert sum(all(r) for r in part["detail"]) == stats["all"]
        ranks.extend(part["detail"])
    suite, engine = key
    details[key] = ranks
    total = len(ranks)
    complete = sum(all(r) for r in ranks)
    first = sum(1 in r for r in ranks)
    print(f"| {suite} | {engine} | {total} | {complete} | {sum(any(r) for r in ranks)}"
          f" | {first} | {100 * complete / total:.2f} |")

print("\n## Paired evidence retrieval\n")
for suite in ("long", "loco"):
    for engine in ("brain", "hybrid"):
        if (suite, engine) not in details or (suite, "gbrain") not in details:
            continue
        a, b = details[suite, engine], details[suite, "gbrain"]
        assert list(map(len, a)) == list(map(len, b))
        wins = sum(all(x) > all(y) for x, y in zip(a, b))
        losses = sum(all(x) < all(y) for x, y in zip(a, b))
        print(f"- {suite}, {engine} vs gbrain: {wins} wins, {losses} losses, {len(a)-wins-losses} ties.")

print("\n## Conflicting owners\n")
print("| Test | Engine | Old owner first | Old owner anywhere in top five | Queries |")
print("|---|---|---:|---:|---:|")
for (suite, engine), parts in sorted(runs.items()):
    if suite in ("contradiction", "corrected"):
        old, stale, total = (sum(p["stats"][k] for p in parts) for k in ["staleFirst", "stale", "queries"])
        print(f"| {suite} | {engine} | {old} | {stale} | {total} |")

print("\n## Resource use by process\n")
print("| Run | Init s | Load s | CPU s | Wall s | Peak MiB | First ms | p50 ms | p95 ms |")
print("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
for key, parts in sorted(runs.items()):
    for part in parts:
        s = part["stats"]
        name = f'{key[0]} {key[1]}' + (f' offset {s.get("skip", 0)}' if len(parts) > 1 else "")
        values = [s[k] / 1000 for k in ["initMs", "loadMs", "cpuMs", "wallMs"]]
        values += [s[k] for k in ["peakMiB", "firstMs", "p50", "p95"]]
        print("| " + name + " | " + " | ".join(f"{v:.2f}" for v in values) + " |")
