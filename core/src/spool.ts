import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { TraceInput } from "./trace.js";

export interface SpoolRecord {
  v: 1;
  at: number;
  trace: TraceInput;
}

export function spoolDir(home: string): string {
  return join(home, "spool");
}

export function activeSpoolPath(home: string, pid = process.pid): string {
  return join(spoolDir(home), `active-${pid}-${Date.now()}.jsonl`);
}

export function appendSpool(home: string, record: SpoolRecord, file = activeSpoolPath(home)): string {
  mkdirSync(spoolDir(home), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "a", 0o600);
  try {
    const line = `${JSON.stringify(record)}\n`;
    const buffer = Buffer.from(line);
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return file;
}

export function spoolFiles(home: string): string[] {
  const dir = spoolDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => join(dir, name));
}

export interface ReplayResult {
  files: string[];
  replayed: number;
  errors: Array<{ file: string; line: number; error: string }>;
}

export function replaySpool(home: string, apply: (record: SpoolRecord) => void): ReplayResult {
  const files = spoolFiles(home);
  const result: ReplayResult = { files, replayed: 0, errors: [] };
  for (const file of files) {
    let failed = false;
    const lines = readFileSync(file, "utf8").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line) continue;
      try {
        const record = JSON.parse(line) as SpoolRecord;
        if (record?.v !== 1 || !record.trace) throw new Error("unsupported spool record");
        apply(record);
        result.replayed += 1;
      } catch (error) {
        failed = true;
        result.errors.push({
          file,
          line: index + 1,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!failed) renameSync(file, file.replace(/\.jsonl$/, ".replayed"));
  }
  return result;
}

export function finalizeSpool(file: string | null): void {
  if (!file || !existsSync(file)) return;
  renameSync(file, file.replace(/\.jsonl$/, ".done"));
}
