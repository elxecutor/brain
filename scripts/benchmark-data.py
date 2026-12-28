import json
import re
import sys
from pathlib import Path

folder = Path(sys.argv[1])
out = Path(sys.argv[2])

def write(name, groups):
    with (out / (name + ".jsonl")).open("w") as target:
        for docs, queries in groups:
            print(json.dumps(dict(docs=docs, queries=queries), ensure_ascii=False), file=target)

def longmem():
    for item in json.loads((folder / "long.json").read_text()):
        if item["question_id"].endswith("_abs"):
            continue
        ids = item["haystack_session_ids"]
        docs = ["\n".join(t["role"] + ": " + t["content"] for t in session)
                for session in item["haystack_sessions"]]
        gold = [ids.index(i) for i in item["answer_session_ids"]]
        yield docs, [[item["question"], gold]]

def locomo():
    for item in json.loads((folder / "loco.json").read_text()):
        chats = item["conversation"]
        turns = [t for key, session in chats.items() if re.fullmatch(r"session_\d+", key) for t in session]
        ids = {t["dia_id"]: i for i, t in enumerate(turns)}
        queries = []
        for qa in item["qa"]:
            if qa["category"] == 5:
                continue
            refs = set(re.findall(r"D\d+:\d+", " ".join(qa.get("evidence", []))))
            if refs and refs <= ids.keys():
                queries.append([qa["question"], sorted(ids[r] for r in refs)])
        yield [t["speaker"] + ": " + t["text"] for t in turns], queries

write("long", longmem())
write("loco", locomo())
