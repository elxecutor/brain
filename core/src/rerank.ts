import { join } from "node:path";
import { brainHome } from "./db.js";
import type { MemoryHit } from "./search.js";

async function load() {
  const { AutoTokenizer, AutoModelForSequenceClassification } = await import("@huggingface/transformers");
  const name = "Xenova/ms-marco-MiniLM-L-6-v2";
  const cache_dir = process.env.BRAIN_MODEL_CACHE || join(brainHome(), ".model-cache");
  const tokenizer = await AutoTokenizer.from_pretrained(name, { cache_dir });
  const classifier = await AutoModelForSequenceClassification.from_pretrained(name, { cache_dir, dtype: "q8" });
  return async (query: string, candidates: MemoryHit[]) => {
    const inputs = tokenizer(candidates.map(() => query), {
      text_pair: candidates.map(hit => hit.snippet), padding: true, truncation: true, max_length: 384,
    });
    const { logits } = await classifier(inputs);
    return candidates.map((hit, i) => ({
      ...hit, score: hit.score + 0.04 / (1 + Math.exp(-Number(logits.data[i]))),
    })).sort((a, b) => b.score - a.score);
  };
}

let model: ReturnType<typeof load> | undefined;

export async function rerank(query: string, hits: MemoryHit[]) {
  if (hits.length < 2 || process.env.BRAIN_RERANK !== "on") return hits;
  try {
    const score = await (model ??= load());
    return [...await score(query, hits.slice(0, 12)), ...hits.slice(12)];
  } catch (error) {
    model = undefined;
    console.error(`Local reranker unavailable: ${String(error)}`);
    return hits;
  }
}
