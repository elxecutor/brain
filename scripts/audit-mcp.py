"""Check the ChatGPT MCP archive as data only, or replay its workload locally."""
import argparse
import json
import os
import random
import re
import statistics
import subprocess
import tempfile
import time
import zipfile


cities = "Lagos Kano Abuja Accra Nairobi Dakar Kigali Ibadan".split()
topics = [
    ("vehicle maintenance", "car repair"),
    ("water purification", "clean drinking supply"),
    ("medical supplies", "hospital equipment"),
    ("food storage", "keeping groceries fresh"),
    ("electricity outages", "power cuts"),
    ("teacher training", "educator workshops"),
    ("road construction", "building highways"),
    ("waste collection", "garbage pickup"),
]
docs = []
queries = []
for city in cities:
    for literal, paraphrase in topics:
        key = f"ref{1000 + len(docs)}"
        docs.append(f"{key} The {city} office handles {literal} under contract {key}.")
        queries.extend([(f"{city} {term}", key) for term in (literal, paraphrase)])
random.Random(321).shuffle(docs)
random.Random(456).shuffle(queries)


def identifiers(mode, text):
    if mode.startswith("g"):
        return [item["slug"].split("/")[-1] for item in json.loads(text)]
    return re.findall(r"\n  (ref\d{4}) ", text)


def report(mode, results):
    ranks = [ids.index(key) + 1 if key in ids[:5] else 0 for (_, key), (_, ids)
             in zip(queries, results, strict=True)]
    times = sorted(ms for ms, _ in results)
    print(mode, "first", ranks.count(1), "top5", sum(bool(r) for r in ranks),
          "p50/p95 ms", statistics.median(times), times[121])


def audit(archive):
    with zipfile.ZipFile(archive) as data:
        for mode in ("bk", "bh", "gk", "gh"):
            rows, calls = [json.loads(data.read(f"scored/{mode}/{name}.json"))
                           for name in ("rows", "rpc")]
            if len(calls) != 223 or any(c["id"] != i or c["result"].get("isError")
                                        for i, c in enumerate(calls, 5)):
                raise ValueError(f"{mode}: unexpected call sequence or tool error")
            results = []
            for (query, key), row, call in zip(queries, rows, calls[65:193], strict=True):
                text = call["result"]["content"][0]["text"]
                ids = identifiers(mode, text)
                if row[1:] != [key in ids[:5], query, key, ids, text]:
                    raise ValueError(f"{mode}: mismatched result for {query}")
                results.append((row[0], ids))
            report(mode, results)


def replay():
    with tempfile.TemporaryDirectory() as home:
        env = dict(os.environ, HOME=home, BRAIN_HOME=home, BRAIN_VECTORS="on", BRAIN_RERANK="off")
        env.pop("BRAIN_POSTGRES_URL", None)
        cli = ["bun", "cli/src/main.ts"]
        subprocess.run(cli + ["init"], env=env, check=True, stdout=subprocess.DEVNULL)
        server = subprocess.Popen(cli + ["mcp"], env=env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, text=True)
        seq = 0

        def rpc(method, params, notify=False):
            nonlocal seq
            seq += 1
            request = dict(jsonrpc="2.0", method=method, params=params)
            if not notify:
                request["id"] = seq
            print(json.dumps(request), file=server.stdin, flush=True)
            if not notify:
                reply = json.loads(server.stdout.readline())
                if reply["id"] != seq or reply["result"].get("isError"):
                    raise ValueError(reply)
                return reply["result"]

        def add(text):
            rpc("tools/call", dict(name="memory_add", arguments=dict(claim=text)))

        def search(query):
            start = time.perf_counter()
            result = rpc("tools/call", dict(name="memory_search",
                         arguments=dict(query=query, kind="engram", limit=5)))
            return (time.perf_counter() - start) * 1000, identifiers("bh", result["content"][0]["text"])

        try:
            rpc("initialize", dict(protocolVersion="2025-03-26", capabilities={},
                                   clientInfo=dict(name="audit", version="1")))
            rpc("notifications/initialized", {}, True)
            rpc("tools/list", {})
            rpc("ping", {})
            for doc in docs:
                add(doc)
            print("first query ms", search(queries[0][0])[0])
            report("local hybrid", [search(q) for q, _ in queries])
            before, after = [], []
            for i, (query, _) in enumerate(queries[:30]):
                before.append(search(query)[0])
                add(f"ref{9000+i} The violet telescope catalog records lunar craters.")
                after.append(search(query)[0])
            print("30 insert pairs, median ms", statistics.median(before), statistics.median(after))
        finally:
            server.stdin.close()
            try:
                if server.wait(timeout=10):
                    raise RuntimeError("MCP server failed")
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
                raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", nargs="?", help="MCP-benchmark.zip; omit to replay Brain locally")
    args = parser.parse_args()
    audit(args.archive) if args.archive else replay()
