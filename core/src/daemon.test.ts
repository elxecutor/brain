import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const cli = join(import.meta.dir, "../../cli/src/main.ts");

test("MCP does not bypass a daemon that refused a write", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-daemon-refusal-");
  const server = Bun.serve({ unix: join(home, "braind.sock"), fetch: () => new Response(null, { status: 409 }) });
  try {
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "memory_add", arguments: { claim: "rejected" } } };
    const child = Bun.spawn([process.execPath, cli, "mcp"], {
      env: { ...process.env, BRAIN_HOME: home },
      stdin: Buffer.from(JSON.stringify(request) + "\n"), stdout: "pipe",
    });
    const reply = await new Response(child.stdout).json() as { result: { isError: boolean } };
    expect(await child.exited).toBe(0);
    expect(reply.result.isError).toBe(true);
    expect(await Bun.file(join(home, "index.db")).exists()).toBe(false);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("MCP routes memory_add through the running daemon", () => {
  const home = mkdtempSync("/tmp/opencode/brain-daemon-mcp-");
  try {
    expect(run(home, "init").exitCode).toBe(0);
    expect(run(home, "start").exitCode).toBe(0);
    const request = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "memory_add", arguments: { claim: "Project color is blue" } },
    };
    const child = Bun.spawnSync({
      cmd: [process.execPath, cli, "mcp"],
      env: { ...process.env, BRAIN_HOME: home },
      stdin: Buffer.from(JSON.stringify(request) + "\n"),
    });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString()).result.content[0].text).toMatch(/^created \S+ \(daemon\)$/);
  } finally {
    run(home, "stop");
    rmSync(home, { recursive: true, force: true });
  }
});

function run(home: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, cli, ...args],
    env: { ...process.env, BRAIN_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("CLI add forwards to the daemon and honours status", () => {
  const home = mkdtempSync("/tmp/opencode/brain-daemon-add-");
  try {
    expect(run(home, "init").exitCode).toBe(0);
    const started = run(home, "start");
    expect(started.exitCode).toBe(0);
    try {
      const added = run(home, "add", "User lives in Lagos", "--kind", "fact", "--predicate", "lives_in", "--json");
      expect(added.exitCode).toBe(0);
      const result = JSON.parse(added.stdout.toString());
      expect(result.via).toBe("daemon");
      expect(result.created).toBe(true);

      const disputed = run(
        home,
        "add",
        "User lives in Abuja",
        "--kind",
        "fact",
        "--predicate",
        "lives_in",
        "--status",
        "disputed",
        "--json",
      );
      expect(disputed.exitCode).toBe(0);
      const listed = JSON.parse(run(home, "engram", "list", "--status", "all", "--json").stdout.toString());
      expect(listed.map((row: { status: string }) => row.status).sort()).toEqual(["active", "disputed"]);

      const check = run(home, "reindex", "--check");
      expect(check.exitCode).toBe(0);
      expect(check.stdout.toString()).toContain("drift       none");
    } finally {
      run(home, "stop");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
