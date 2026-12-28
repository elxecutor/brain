import { join } from "node:path";
import { brainHome } from "brain-core";

interface DaemonHealth {
  pid: number;
  schema: string;
  uptimeMs: number;
  counts: { traces: number; fts: number; pending: number };
  spool: { replayed: number; errors: unknown[] };
  ingest: { everySeconds: number; lastAt: number | null; lastAdded: number | null; lastError: string | null };
}

export function socketPath(): string {
  return join(brainHome(), "braind.sock");
}

async function daemonFetch(path: string, init: RequestInit = {}): Promise<Response | null> {
  try {
    return await fetch(`http://localhost${path}`, { ...init, unix: socketPath() } as RequestInit & {
      unix: string;
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (path === "/v1/engram" && code !== "ENOENT" && code !== "ECONNREFUSED") {
      throw new Error("Daemon write unconfirmed; check brain status before retrying", { cause: error });
    }
    return null;
  }
}

export async function daemonHealth(): Promise<DaemonHealth | null> {
  const response = await daemonFetch("/v1/health");
  if (!response || !response.ok) return null;
  try {
    return (await response.json()) as DaemonHealth;
  } catch {
    return null;
  }
}

export function daemonPost(path: "/v1/ingest" | "/v1/engram" | "/v1/shutdown", body?: unknown) {
  if (body === undefined) return daemonFetch(path, { method: "POST" });
  return daemonFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
