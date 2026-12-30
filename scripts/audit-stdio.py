"""Verify the scored stdio-evidence.zip captures without executing archive code."""
import csv
import hashlib
import json
import re
import statistics
import sys
import zipfile
from collections import defaultdict


def audit(bundle):
    for line in bundle.read("SHA256SUMS").decode().splitlines():
        expected, path = line.split(None, 1)
        if hashlib.sha256(bundle.read(path)).hexdigest() != expected:
            raise ValueError(f"Checksum mismatch: {path}")

    groups = defaultdict(list)
    for row in csv.DictReader(bundle.read("per_query.csv").decode().splitlines()):
        if re.fullmatch(r"10000?[bg][kh][123]", row["run"]):
            groups[row["run"]].append(row)

    samples = defaultdict(list)
    for run, rows in groups.items():
        base = f"runs/{run}/"
        size = re.match(r"\d+", run)[0]
        questions = json.loads(bundle.read(f"{size}.json"))[1]
        ids = json.loads(bundle.read(base + "ids")) if "b" in run else {}
        requests, replies = {}, {}
        for line in bundle.open(base + "wire"):
            _, direction, raw = json.loads(line)
            message = json.loads(raw)
            target = requests if direction == ">" else replies
            target[message.get("id")] = message

        seen = set()
        for row in rows:
            rpc = int(row["rpc_id"])
            index = int(row["j"])
            question = questions[index]
            args = requests[rpc]["params"]["arguments"]
            scope = "claim" if args.get("kind") == "engram" else "default"
            text = replies[rpc]["result"]["content"][0]["text"]
            if ids:
                hits = [ids[key] for key in re.findall(r"^.*?\[engram/\w+\] (eng_\w+)", text, re.M)]
            else:
                hits = [item["slug"].split("/")[-1] for item in json.loads(text)]
            gold = set(question["gold"])
            recall = len(gold.intersection(hits[:5])) / len(gold)
            complete = gold.issubset(hits[:5])
            if ((scope, index) in seen or scope != row["scope"] or
                    args["query"] != question["q"] or hits != row["top"].split() or
                    abs(recall - float(row["R5"])) > 1e-7 or complete != float(row["complete5"])):
                raise ValueError(f"Inconsistent capture: {run} RPC {rpc}")
            seen.add((scope, index))
            samples[run[:-1], scope].append((recall, complete, float(row["ms"])))

    if len(samples) != 9 or any(len(values) != 1536 for values in samples.values()):
        raise ValueError("Incomplete run coverage")
    for mode, values in sorted(samples.items()):
        recall, complete, ms = zip(*values)
        print(*mode, "R@5", statistics.mean(recall), "complete", statistics.mean(complete),
              "median ms", statistics.median(ms))


if __name__ == "__main__":
    with zipfile.ZipFile(sys.argv[1]) as archive:
        audit(archive)
