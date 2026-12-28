import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "bun:sqlite";

const MAX_BYTES = 64 * 1024 * 1024;

export interface AttachmentReport {
  referenced: number;
  stored: number;
  embedded: number;
  missing: number;
  unsupported: number;
  oversized: number;
  blocked: number;
}

export function archiveAttachments(
  db: Database,
  sourcePath: string,
  sourceKey: string,
  mode: "none" | "safe" | "all" = "safe",
  allowRoots: string[] = [],
  capturedSince = 0,
): AttachmentReport {
  const path = resolve(sourcePath);
  const uris = new Set<string>();
  const roots = allowRoots.map((root) => resolve(root));
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    if ((record.type === "file" || record.type === "image" || record.type === "attachment") && typeof record.url === "string") {
      uris.add(record.url);
    }
    for (const child of Object.values(record)) visit(child);
  };
  const rows = db.prepare(
    "SELECT row_json FROM raw_record WHERE source_key = ? AND captured_at >= ? AND table_name IN ('part', 'session_part', 'session_message')",
  );
  for (const row of rows.iterate(sourceKey, capturedSince) as Iterable<{ row_json: string }>) {
    const record = JSON.parse(row.row_json);
    if (typeof record.data !== "string") continue;
    try {
      visit(JSON.parse(record.data));
    } catch {
      continue;
    }
  }

  const report: AttachmentReport = { referenced: uris.size, stored: 0, embedded: 0, missing: 0, unsupported: 0, oversized: 0, blocked: 0 };
  const insert = db.prepare(
    "INSERT OR IGNORE INTO raw_attachment (source_path, source_key, uri, content_hash, content, captured_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const uri of uris) {
    if (uri.startsWith("data:")) {
      report.embedded += 1;
      continue;
    }
    if (!uri.startsWith("file:")) {
      report.unsupported += 1;
      continue;
    }
    if (mode === "none") {
      report.blocked += 1;
      continue;
    }
    let fd: number | undefined;
    const directories: number[] = [];
    let content: Buffer | undefined;
    try {
      const file = fileURLToPath(uri);
      const absolute = resolve(file);
      const allowed = roots.some((root) => {
        const rel = relative(root, absolute);
        return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
      });
      if (mode === "safe" && !allowed) {
        report.blocked += 1;
        continue;
      }
      const components = absolute.split(sep).filter(Boolean);
      let parent = openSync(sep, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      directories.push(parent);
      for (const component of components.slice(0, -1)) {
        parent = openSync(`/proc/self/fd/${parent}/${component}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        directories.push(parent);
      }
      fd = openSync(`/proc/self/fd/${parent}/${components.at(-1)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        report.unsupported += 1;
        continue;
      }
      if (stat.size > MAX_BYTES) {
        report.oversized += 1;
        continue;
      }
      content = readFileSync(fd);
      if (content.length > MAX_BYTES) {
        report.oversized += 1;
        content = undefined;
        continue;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") report.missing += 1;
      else report.unsupported += 1;
    } finally {
      if (fd !== undefined) closeSync(fd);
      for (const directory of directories.reverse()) closeSync(directory);
    }
    if (content) {
      const hash = createHash("sha256").update(content).digest("hex");
      report.stored += insert.run(path, sourceKey, uri, hash, content, Date.now()).changes;
    }
  }
  return report;
}
