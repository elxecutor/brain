import {
  existsSync,
  fsyncSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { brainHome } from "./db.js";

export interface Vault {
  root: string;
}

export type VaultScalar = string | number | boolean | null;
export type VaultFields = Array<[string, VaultScalar | string[]]>;
export type VaultValue = VaultScalar | string[];

export function vaultPath(home = brainHome()): string {
  return join(home, "vault");
}

export function openVault(home = brainHome()): Vault {
  return { root: vaultPath(home) };
}

const DIRS = [
  "core",
  "engrams",
  "entities",
  "threads",
  "decisions",
  "traces",
  "meta",
];

export function initVault(home = brainHome()): { root: string; created: boolean; git: boolean } {
  const root = vaultPath(home);
  const created = !existsSync(root);
  mkdirSync(root, { recursive: true });
  for (const dir of DIRS) mkdirSync(join(root, dir), { recursive: true });

  const ignore = join(root, ".gitignore");
  if (!existsSync(ignore)) {
    atomicWrite(ignore, "*.tmp\n*.bak\nindex.db*\nspool/\nlogs/\ncache/\n");
  }

  let git = false;
  if (!existsSync(join(root, ".git"))) {
    const result = Bun.spawnSync({
      cmd: ["git", "init", "--quiet", root],
      stdout: "pipe",
      stderr: "pipe",
    });
    git = result.exitCode === 0;
    if (!git) {
      throw new Error(`git init failed in vault: ${result.stderr.toString().trim()}`);
    }
  }
  return { root, created, git };
}

function quote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function renderValue(value: VaultScalar): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`cannot write non-finite number ${value}`);
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return quote(value);
}

function renderFields(fields: VaultFields): string {
  const lines: string[] = [];
  for (const [key, value] of fields) {
    if (Array.isArray(value)) {
      lines.push(`${key}: [${value.map(quote).join(", ")}]`);
    } else {
      lines.push(`${key}: ${renderValue(value)}`);
    }
  }
  return lines.join("\n");
}

function fsyncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is best-effort on filesystems that do not support it.
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    const buffer = Buffer.from(content);
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(join(path, ".."));
}

export function writeMarkdown(vault: Vault, relPath: string, fields: VaultFields, body: string): void {
  const target = join(vault.root, relPath);
  mkdirSync(join(target, ".."), { recursive: true });
  const frontmatter = renderFields(fields);
  const content = `---\n${frontmatter}\n---\n\n${body.trimEnd()}\n`;
  atomicWrite(target, content);
}

function parseScalar(raw: string): VaultScalar {
  const value = raw.trim();
  if (value === "null" || value === "~") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return value.slice(1, -1).replace(/\\"/g, '"');
  }
  if (/^-?\d+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  if (/^-?\d+\.\d+$/.test(value)) return Number(value);
  return value;
}

function splitInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1);
  const items: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i];
    if (char === "'") {
      current += char;
      if (inner[i + 1] === "'") {
        current += inner[i + 1];
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (char === "," && !quoted) {
      items.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) items.push(current);
  return items.map((item) => {
    const parsed = parseScalar(item);
    return typeof parsed === "string" ? parsed : String(parsed);
  });
}

export function parseMarkdown(content: string, relPath: string): { fields: Record<string, VaultValue>; body: string } {
  if (!content.startsWith("---\n")) throw new Error(`missing frontmatter: ${relPath}`);
  const end = content.indexOf("\n---\n", 4);
  if (end < 0) throw new Error(`unterminated frontmatter: ${relPath}`);
  const frontmatter = content.slice(4, end);
  const body = content.slice(end + 5).replace(/^\n+/, "");
  const fields: Record<string, VaultValue> = {};
  for (const line of frontmatter.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error(`bad frontmatter line in ${relPath}: ${line}`);
    const key = line.slice(0, colon).trim();
    const raw = line.slice(colon + 1).trim();
    if (raw.startsWith("[") && raw.endsWith("]")) {
      fields[key] = splitInlineArray(raw);
    } else {
      fields[key] = parseScalar(raw);
    }
  }
  return { fields, body };
}

export function listMarkdown(vault: Vault, relDir: string): string[] {
  const root = join(vault.root, relDir);
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(relative(vault.root, full).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

export function readMarkdown(vault: Vault, relPath: string): { fields: Record<string, VaultValue>; body: string } {
  return parseMarkdown(readFileSync(join(vault.root, relPath), "utf8"), relPath);
}

export function commitVault(vault: Vault, message = "vault: sync"): { committed: boolean; files: string[] } {
  const status = Bun.spawnSync({
    cmd: ["git", "-C", vault.root, "status", "--porcelain"],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (status.exitCode !== 0) throw new Error(`git status failed: ${status.stderr.toString().trim()}`);
  const files = status.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (files.length === 0) return { committed: false, files };
  const add = Bun.spawnSync({ cmd: ["git", "-C", vault.root, "add", "-A"], stdout: "pipe", stderr: "pipe" });
  if (add.exitCode !== 0) throw new Error(`git add failed: ${add.stderr.toString().trim()}`);
  const commit = Bun.spawnSync({
    cmd: ["git", "-C", vault.root, "commit", "--quiet", "-m", message],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (commit.exitCode !== 0) throw new Error(`git commit failed: ${commit.stderr.toString().trim()}`);
  return { committed: true, files };
}
