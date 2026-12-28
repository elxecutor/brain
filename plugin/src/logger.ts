import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LOG_DIR = join(homedir(), ".brain");
const LOG_FILE = join(LOG_DIR, "brain.log");

let initialized = false;

export function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    if (!initialized) {
      mkdirSync(LOG_DIR, { recursive: true });
      initialized = true;
    }
    appendFileSync(LOG_FILE, line, { flag: "a" });
  } catch {
    /* best-effort */
  }
}
