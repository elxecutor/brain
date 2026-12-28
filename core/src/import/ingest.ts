import type { BrainDb } from "../db.js";
import { importOpencode, type ImportOptions, type ImportReport } from "./opencode.js";

export interface IngestOptions extends Omit<ImportOptions, "since"> {}

export interface IngestReport extends ImportReport {
  watermarkBefore: number;
  watermarkAfter: number;
}

export function ingestOpencode(db: BrainDb, opts: IngestOptions): IngestReport {
  const sourceKey = opts.sourceKey ?? "opencode";
  const read = (): number | undefined => {
    try {
      const row = db.prepare("SELECT last_time FROM sync_state WHERE source_key = ?").get(sourceKey) as
        | { last_time: number }
        | undefined;
      return row?.last_time;
    } catch {
      return undefined;
    }
  };
  const before = read() ?? 0;
  const report = importOpencode(db, { ...opts, sourceKey, since: before });
  const after = read() ?? before;
  return { ...report, watermarkBefore: before, watermarkAfter: after };
}
