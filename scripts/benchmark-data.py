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

def array_items(path):
    """Decode the public JSON array one history at a time."""
    decoder = json.JSONDecoder()
    with path.open(encoding="utf-8") as source:
        buffer = source.read(65536).lstrip()
        if not buffer.startswith("["):
            raise ValueError("Expected a JSON array")
        buffer = buffer[1:]
        first = True
        while True:
            buffer = buffer.lstrip()
            if buffer.startswith("]"):
                return
            if buffer and not first:
                if not buffer.startswith(","):
                    raise ValueError("Expected a comma")
                buffer = buffer[1:].lstrip()
                first = True
            try:
                item, end = decoder.raw_decode(buffer)
            except json.JSONDecodeError:
                block = source.read(65536)
                if not block:
                    raise
                buffer += block
                continue
            yield item
            first = False
            buffer = buffer[end:]

def longmem():
    for item in array_items(folder / "long.json"):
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
