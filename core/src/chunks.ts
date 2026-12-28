export interface ChunkSpan {
  start: number;
  end: number;
  chunk_tokens: number;
}

export type CountTokens = (text: string) => number;

export function chunkSettings() {
  const snap = process.env.BRAIN_CHUNK_SNAP_TO_BOUNDARY ?? "true";
  const chunkTokens = Number(process.env.BRAIN_CHUNK_TOKENS ?? 200);
  const chunkOverlapTokens = Number(process.env.BRAIN_CHUNK_OVERLAP_TOKENS ?? 50);
  const chunkSnapMaxDrift = Number(process.env.BRAIN_CHUNK_SNAP_MAX_DRIFT ?? 10);
  if (![chunkTokens, chunkOverlapTokens, chunkSnapMaxDrift].every(Number.isSafeInteger) ||
      chunkOverlapTokens < 0 || chunkOverlapTokens >= chunkTokens || chunkSnapMaxDrift < 0 ||
      !["true", "false"].includes(snap)) throw new Error("Invalid BRAIN_CHUNK settings");
  return { chunkTokens, chunkOverlapTokens, chunkSnapMaxDrift, chunkSnapToBoundary: snap === "true" };
}

// Offsets always address the original string, never a decoded/normalized token stream.
function boundaries(text: string, count: CountTokens, limit: number): number[] {
  const offsets = new Set<number>();
  let fence: { marker: string; start: number; comments: number[] } | undefined;
  function finish(end: number) {
    if (!fence) return;
    const size = count(text.slice(fence.start, end));
    if (size > limit && fence.comments.length * limit >= size) {
      for (const offset of fence.comments) offsets.add(offset);
    }
    offsets.add(end);
    fence = undefined;
  }
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = match[0];
    const start = match.index;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence.marker) && line.trim() === marker) finish(start + line.length);
      else if (/^(?:\/\/|#|--)/.test(line)) fence.comments.push(start);
    } else if (marker) {
      offsets.add(start);
      fence = { marker, start, comments: [] };
    } else if (!line.trim()) offsets.add(start + line.length);
    else if (/^(?:#{1,6}(?:\s|$)|(?:[-*+]|\d+\.)\s|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(line)) {
      offsets.add(start);
    }
  }
  finish(text.length);
  offsets.add(text.length);
  return [...offsets].filter(Boolean);
}

// Find the longest fitting prefix or suffix. Grow the probe gradually for long archives.
function fit(text: string, start: number, end: number, budget: number, count: CountTokens, tail = false) {
  const size = end - start;
  const measure = (length: number) => count(tail ? text.slice(end - length, end) : text.slice(start, start + length));
  let low = 0, high = Math.min(size, budget * 4 + 1);
  while (high < size && measure(high) <= budget) {
    low = high;
    high = Math.min(size, high * 2);
  }
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measure(mid) <= budget) low = mid;
    else high = mid - 1;
  }
  let edge = tail ? end - low : start + low;
  if (edge > start && edge < end && /[\uDC00-\uDFFF]/.test(text[edge])) edge += tail ? 1 : -1;
  return edge;
}

export function splitChunks(text: string, count: CountTokens, options = chunkSettings()): ChunkSpan[] {
  const { chunkTokens: target, chunkOverlapTokens: overlap, chunkSnapToBoundary: snap } = options;
  const limit = target + (snap ? options.chunkSnapMaxDrift : 0);
  const ends = snap ? boundaries(text, count, target) : [text.length];
  const spans: ChunkSpan[] = [];
  let start = 0, covered = 0;
  for (const blockEnd of ends) {
    if (blockEnd <= covered) continue;
    const blockSize = count(text.slice(covered, blockEnd));
    if (!blockSize) continue;
    if (start < covered && blockSize <= limit && count(text.slice(start, blockEnd)) > limit) {
      start = fit(text, start, covered, limit - blockSize, count, true);
      if (count(text.slice(start, blockEnd)) > limit) start = covered;
    }
    while (covered < blockEnd) {
      let end = blockEnd;
      if (blockSize > limit && (blockEnd - start > limit * 8 || count(text.slice(start, blockEnd)) > limit)) {
        end = fit(text, start, blockEnd, target, count);
        if (snap && end < blockEnd) {
          const next = /\s/.test(text[end - 1]) ? 0 : text.slice(end, Math.min(blockEnd, end + 128)).search(/\s/);
          if (next >= 0 && count(text.slice(start, end + next)) <= limit) end += next;
          else {
            const last = text.slice(start, end).search(/\s+\S*$/);
            if (start + last > covered && text.slice(covered, start + last).trim()) end = start + last;
          }
        }
      }
      if (end <= covered || count(text.slice(start, end)) > limit) {
        if (start < covered) { start = covered; continue; }
        throw new Error("Chunk budget too small for a Unicode character");
      }
      const chunk_tokens = count(text.slice(start, end));
      if (chunk_tokens) spans.push({ start, end, chunk_tokens });
      covered = end;
      if (end === text.length) break;
      start = overlap ? fit(text, start, end, overlap, count, true) : end;
      if (start > 0 && start < end && !/\s/.test(text[start - 1] + text[start])) {
        const next = text.slice(start, end).search(/\s/);
        if (next > 0 && count(text.slice(start + next, end))) start += next;
      }
    }
  }
  return spans;
}
