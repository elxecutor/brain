import { Database } from "bun:sqlite";
import type { BrainDb } from "../db.js";
import { shortId } from "../ids.js";
import { upsertTrace } from "../trace.js";
import { archiveRaw } from "./raw.js";
import { archiveAttachments, type AttachmentReport } from "./attachments.js";

export interface ImportOptions {
  sourcePath: string;
  sourceKey?: string;
  limit?: number;
  since?: number;
  dryRun?: boolean;
  includeLegacy?: boolean;
  attachments?: "none" | "safe" | "all";
  allowRoots?: string[];
}

export interface ImportReport {
  sourceKey: string;
  since: number;
  watermark: number;
  sessions: number;
  turns: number;
  tools: number;
  system: number;
  textless: number;
  skipped: number;
  orphans: number;
  malformed: number;
  conflicts: number;
  replayConflicts: number;
  unknownRoles: number;
  bytes: number;
  elapsedMs: number;
  byHost: Record<string, number>;
  rawSeen: number;
  rawInserted: number;
  rawEncoded: number;
  attachments: AttachmentReport | null;
}

interface SourceRow {
  id: string;
  title?: string | null;
  time_created?: number | null;
  time_updated?: number | null;
  directory?: string | null;
}

interface LegacyMessage {
  id: string;
  time_created: number;
  data: string;
}

interface LegacyPart {
  id: string;
  message_id: string;
  data: string;
}

interface ToolPart {
  id: string;
  name: string;
  at: number;
  text: string;
}

interface TurnRecord {
  externalId: string;
  userText: string;
  startedAt: number;
  seq: number | null;
  assistant: string[];
  tools: ToolPart[];
  lastAt: number | null;
  provider: string | null;
  model: string | null;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined;
  return Boolean(row);
}

function columnExists(db: Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function timeColumn(db: Database, table: string): string {
  return columnExists(db, table, "time_updated") ? "time_updated" : "time_created";
}

function textOfPart(part: any): string {
  if (typeof part?.text === "string") return part.text;
  if (typeof part?.content === "string") return part.content;
  if (Array.isArray(part?.content)) {
    return part.content
      .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function toolText(part: any): string {
  const state = part?.state ?? {};
  const content = state.content ?? state.output ?? state.error;
  if (Array.isArray(content)) {
    const text = content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
    if (text) return text;
  }
  if (typeof content === "string") return content;
  if (typeof state.title === "string") return state.title;
  return "";
}

function summarizeModel(anyMessage: any): { provider: string | null; model: string | null } {
  const model = anyMessage?.model ?? {};
  const provider = model.providerID ?? anyMessage?.providerID ?? null;
  const id = model.id ?? model.modelID ?? anyMessage?.modelID ?? null;
  return { provider, model: id };
}

function ensureSource(db: BrainDb, session: SourceRow, host: string, kind: string): string {
  const id = shortId("src", host, session.id);
  db.prepare(
    `INSERT INTO source (id, kind, host, external_id, project, started_at, imported_at, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       imported_at = excluded.imported_at,
       project = COALESCE(excluded.project, source.project),
       meta = excluded.meta`,
  ).run(
    id,
    kind,
    host,
    session.id,
    session.directory ?? null,
    session.time_created ?? null,
    Date.now(),
    JSON.stringify({ title: session.title ?? null }),
  );
  return id;
}

function newTurn(
  externalId: string,
  startedAt: number,
  seq: number | null,
  model: { provider: string | null; model: string | null },
): TurnRecord {
  return {
    externalId,
    userText: "",
    startedAt,
    seq,
    assistant: [],
    tools: [],
    lastAt: null,
    provider: model.provider,
    model: model.model,
  };
}

function addTool(
  turn: TurnRecord,
  id: string,
  name: string,
  text: string,
  at: number,
): "added" | "conflict" {
  const existing = turn.tools.find((tool) => tool.id === id);
  if (!existing) {
    turn.tools.push({ id, name, text, at });
    return "added";
  }
  if (existing.name !== name || existing.text !== text) return "conflict";
  return "added";
}

export function importOpencode(db: BrainDb, opts: ImportOptions): ImportReport {
  const started = Date.now();
  const sourceKey = opts.sourceKey ?? "opencode";
  const since = opts.since ?? 0;

  const src = new Database(opts.sourcePath, { readonly: true });
  try {
    src.exec("PRAGMA busy_timeout = 5000");
    src.exec("BEGIN");

    const report: ImportReport = {
      sourceKey,
      since,
      watermark: 0,
      sessions: 0,
      turns: 0,
      tools: 0,
      system: 0,
      textless: 0,
      skipped: 0,
      orphans: 0,
      malformed: 0,
      conflicts: 0,
      replayConflicts: 0,
      unknownRoles: 0,
      bytes: 0,
      elapsedMs: 0,
      byHost: {},
      rawSeen: 0,
      rawInserted: 0,
      rawEncoded: 0,
      attachments: null,
    };

    const parseJson = (raw: string): any => {
      try {
        return JSON.parse(raw);
      } catch {
        report.malformed += 1;
        return {};
      }
    };

    const hasV2 =
      tableExists(src, "session_v2") &&
      tableExists(src, "session_message") &&
      tableExists(src, "session_part");
    const hasLegacy = opts.includeLegacy !== false && tableExists(src, "session") && tableExists(src, "message");

    let v2Sessions: SourceRow[] = [];
    if (hasV2) {
      const column = timeColumn(src, "session_v2");
      const where = since > 0 ? `WHERE ${column} > ?` : "";
      const rows = src
        .prepare(`SELECT * FROM session_v2 ${where} ORDER BY time_created ASC, id ASC`)
        .all(...(since > 0 ? [since] : [])) as SourceRow[];
      v2Sessions = opts.limit ? rows.slice(0, opts.limit) : rows;
    }

    let legacySessions: SourceRow[] = [];
    if (hasLegacy) {
      const column = timeColumn(src, "session");
      const conditions: string[] = [];
      if (hasV2) conditions.push("id NOT IN (SELECT id FROM session_v2)");
      if (since > 0) conditions.push(`${column} > ?`);
      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const rows = src
        .prepare(`SELECT * FROM session ${where} ORDER BY time_created ASC, id ASC`)
        .all(...(since > 0 ? [since] : [])) as SourceRow[];
      legacySessions = opts.limit ? rows.slice(0, opts.limit) : rows;
    }

    report.sessions = v2Sessions.length + legacySessions.length;
    const scopes =
      since > 0
        ? {
            ...(hasV2 ? { session_v2: v2Sessions.map((session) => session.id) } : {}),
            ...(hasLegacy ? { session: legacySessions.map((session) => session.id) } : {}),
          }
        : undefined;

    const scanFrom = since > 0 ? started : 0;
    const raw = archiveRaw(src, db, opts.sourcePath, {
      ...opts,
      sourceKey,
      ...(scopes ? { scopes } : {}),
    });
    report.rawSeen = raw.seen;
    report.rawInserted = raw.inserted;
    report.rawEncoded = raw.encoded;
    if (!opts.dryRun) {
      report.attachments =
        scanFrom === 0 || report.rawInserted > 0
          ? archiveAttachments(
              db,
              opts.sourcePath,
              sourceKey,
              opts.attachments ?? "safe",
              opts.allowRoots,
              scanFrom,
            )
          : { referenced: 0, stored: 0, embedded: 0, missing: 0, unsupported: 0, oversized: 0, blocked: 0 };
    }

    const count = (kind: string) => {
      report.byHost[kind] = (report.byHost[kind] ?? 0) + 1;
    };

    const writeSystem = (
      sourceId: string,
      sessionId: string,
      externalId: string,
      text: string,
      at: number,
    ): void => {
      report.system += 1;
      count("system");
      if (opts.dryRun) return;
      upsertTrace(db, {
        sourceId,
        sessionId,
        externalId,
        userText: text,
        startedAt: at,
        kind: "system",
      });
    };

    const writeTurn = (sourceId: string, sessionId: string, turn: TurnRecord): void => {
      const userText = turn.userText;
      const assistant = turn.assistant.join("\n\n");

      const kind = userText.trim() ? "conversation" : "attachment";
      if (!userText.trim()) report.textless += 1;

      report.bytes += userText.length + assistant.length;
      report.turns += 1;
      count(kind);

      if (!opts.dryRun) {
        upsertTrace(db, {
          sourceId,
          sessionId,
          externalId: turn.externalId,
          userText: userText || "[no user text]",
          assistantText: assistant || null,
          startedAt: turn.startedAt,
          completedAt: turn.lastAt,
          seq: turn.seq,
          modelProvider: turn.provider,
          modelId: turn.model,
          kind,
        }, () => { report.replayConflicts += 1; });
      }

      for (const tool of turn.tools) {
        report.tools += 1;
        count("tool");
        if (opts.dryRun) continue;
        upsertTrace(db, {
          sourceId,
          sessionId,
          externalId: `tool:${sessionId}:${tool.id}`,
          userText: `[tool:${tool.name}] ${tool.text}`,
          startedAt: tool.at,
          kind: "tool",
        });
      }
    };

    const project = () => {
      if (hasV2) {
        const messagesStmt = src.prepare(
          `SELECT id, type, seq, time_created, data
             FROM session_message
            WHERE session_id = ?
            ORDER BY time_created ASC, seq ASC, id ASC`,
        );
        const partsStmt = src.prepare(
          `SELECT message_id, type, ordinal, data
             FROM session_part
            WHERE session_id = ?
            ORDER BY message_id ASC, ordinal ASC`,
        );

        for (const session of v2Sessions) {
          const sourceId = shortId("src", "opencode", session.id);
          if (!opts.dryRun) ensureSource(db, session, "opencode", "opencode");

          const messages = messagesStmt.all(session.id) as Array<{
            id: string;
            type: string;
            seq: number | null;
            time_created: number;
            data: string;
          }>;
          const parts = partsStmt.all(session.id) as Array<{
            message_id: string;
            type: string;
            ordinal: number | null;
            data: string;
          }>;
          const partsByMessage = new Map<string, typeof parts>();
          for (const part of parts) {
            const list = partsByMessage.get(part.message_id) ?? [];
            list.push(part);
            partsByMessage.set(part.message_id, list);
          }

          let current: TurnRecord | null = null;
          const flush = () => {
            if (!current) return;
            writeTurn(sourceId, session.id, current);
            current = null;
          };

          for (const msg of messages) {
            const data = parseJson(msg.data);

            if (msg.type === "user") {
              flush();
              current = newTurn(msg.id, msg.time_created, msg.seq, summarizeModel(data));
              current.userText = typeof data.text === "string" ? data.text : textOfPart(data);
              continue;
            }

            if (msg.type === "assistant") {
              if (!current) {
                report.orphans += 1;
                continue;
              }
              current.lastAt = msg.time_created;
              if (!current.model) {
                const model = summarizeModel(data);
                current.provider = model.provider;
                current.model = model.model;
              }

              const messageParts = partsByMessage.get(msg.id) ?? [];
              const partTexts = messageParts
                .filter((part) => part.type === "text")
                .map((part) => textOfPart(parseJson(part.data)))
                .filter(Boolean);
              const contentTexts = Array.isArray(data.content)
                ? data.content
                    .filter((part: any) => part?.type === "text")
                    .map((part: any) => textOfPart(part))
                    .filter(Boolean)
                : [];
              current.assistant.push(...(partTexts.length > 0 ? partTexts : contentTexts));

              if (Array.isArray(data.content)) {
                data.content.forEach((part: any, index: number) => {
                  if (part?.type !== "tool") return;
                  const id = String(part.id ?? `${msg.id}:content:${index}`);
                  const result = addTool(
                    current as TurnRecord,
                    id,
                    String(part.name ?? "unknown"),
                    toolText(part),
                    msg.time_created,
                  );
                  if (result === "conflict") report.conflicts += 1;
                });
              }

              for (const part of messageParts) {
                if (part.type !== "tool") continue;
                const body = parseJson(part.data);
                const id = String(body.id ?? `${msg.id}:part:${part.ordinal ?? 0}`);
                const result = addTool(
                  current as TurnRecord,
                  id,
                  String(body.name ?? "unknown"),
                  toolText(body),
                  msg.time_created,
                );
                if (result === "conflict") report.conflicts += 1;
              }
              continue;
            }

            if (msg.type === "compaction") {
              const summary = typeof data.summary === "string" ? data.summary : "";
              if (!summary.trim()) {
                report.skipped += 1;
                continue;
              }
              const body = `[compaction] ${summary.trim()}`;
              report.bytes += body.length;
              if (current) current.lastAt = msg.time_created;
              writeSystem(sourceId, session.id, `compaction:${msg.id}`, body, msg.time_created);
              continue;
            }
          }

          flush();
        }
      }

      if (hasLegacy) {
        const messageStmt = src.prepare(
          "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC",
        );
        const partStmt = src.prepare(
          "SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC",
        );

        for (const session of legacySessions) {
          const sourceId = shortId("src", "opencode-legacy", session.id);
          if (!opts.dryRun) ensureSource(db, session, "opencode-legacy", "opencode-legacy");

          const messages = messageStmt.all(session.id) as LegacyMessage[];
          const parts = partStmt.all(session.id) as LegacyPart[];
          const partsByMessage = new Map<string, LegacyPart[]>();
          for (const part of parts) {
            const list = partsByMessage.get(part.message_id) ?? [];
            list.push(part);
            partsByMessage.set(part.message_id, list);
          }

          let current: TurnRecord | null = null;
          const flush = () => {
            if (!current) return;
            writeTurn(sourceId, session.id, current);
            current = null;
          };

          for (const msg of messages) {
            const data = parseJson(msg.data);
            const role = data.role;
            const messageParts = partsByMessage.get(msg.id) ?? [];

            if (role === "user") {
              flush();
              current = newTurn(msg.id, msg.time_created, null, summarizeModel(data));
              current.userText = messageParts
                .map((part) => parseJson(part.data))
                .filter((body) => body?.type === "text")
                .map((body) => textOfPart(body))
                .filter(Boolean)
                .join("\n");
              continue;
            }

            if (role !== "assistant") {
              report.unknownRoles += 1;
              continue;
            }

            if (!current) {
              report.orphans += 1;
              continue;
            }

            current.lastAt = msg.time_created;
            for (const part of messageParts) {
              const body = parseJson(part.data);
              if (body?.type === "text") {
                const text = textOfPart(body);
                if (text) current.assistant.push(text);
              } else if (body?.type === "tool") {
                const id = String(body.callID ?? part.id);
                const result = addTool(
                  current,
                  id,
                  String(body.tool ?? body.name ?? "unknown"),
                  toolText(body),
                  msg.time_created,
                );
                if (result === "conflict") report.conflicts += 1;
              }
            }
          }

          flush();
        }
      }
    };
    if (opts.dryRun) project();
    else db.transaction(project)();

    const times = [...v2Sessions, ...legacySessions].map((session) =>
      Number(session.time_updated ?? session.time_created ?? 0),
    );
    const max = times.length > 0 ? Math.max(...times) : 0;
    if (!opts.dryRun && opts.limit === undefined) {
      if (max > 0) {
        db.prepare(
          `INSERT INTO sync_state (source_key, last_time, updated_at, sessions)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(source_key) DO UPDATE SET
             last_time = MAX(sync_state.last_time, excluded.last_time),
             updated_at = excluded.updated_at,
             sessions = excluded.sessions`,
        ).run(sourceKey, max, Date.now(), v2Sessions.length + legacySessions.length);
      }
      const state = db.prepare("SELECT last_time FROM sync_state WHERE source_key = ?").get(sourceKey) as
        | { last_time: number }
        | undefined;
      report.watermark = state?.last_time ?? since;
    } else {
      report.watermark = Math.max(max, since);
    }

    src.exec("COMMIT");
    report.elapsedMs = Date.now() - started;
    return report;
  } finally {
    try {
      if (src.inTransaction) src.exec("ROLLBACK");
    } finally {
      src.close();
    }
  }
}
