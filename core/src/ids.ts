import { createHash } from "node:crypto";

export function digest(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

export function shortId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${digest(...parts).slice(0, 20)}`;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}
