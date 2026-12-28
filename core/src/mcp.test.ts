import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const cli = join(import.meta.dir, "../../cli/src/main.ts");

test("stdio rejects oversized frames once and recovers for initialization and ping", async () => {
  const init = { jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2025-06-18" } };
  const child = Bun.spawn([process.execPath, cli, "mcp"], { stdin: "pipe", stdout: "pipe" });
  const output = new Response(child.stdout).text();
  child.stdin.write("x".repeat(1024 * 1024 + 2048) + "\n");
  for (const request of [
    { ...init, id: 1, params: { protocolVersion: 42 } },
    { ...init, id: 2 }, { ...init, id: 3 },
    { jsonrpc: "2.0", id: "🌿", method: "ping" },
  ]) child.stdin.write(JSON.stringify(request) + "\n");
  await child.stdin.end();
  const replies = (await output).trim().split("\n").map(line => JSON.parse(line));
  expect(await child.exited).toBe(0);
  expect(replies.map(reply => reply.error?.code ?? reply.id)).toEqual([-32600, -32602, 2, -32600, "🌿"]);
  expect(replies[2].result.protocolVersion).toBe("2025-06-18");
});

test("stdio exits cleanly on SIGTERM while waiting for another frame", async () => {
  const child = Bun.spawn([process.execPath, cli, "mcp"], { stdin: "pipe", stdout: "pipe" });
  try {
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    await child.stdin.flush();
    const reply = await child.stdout.getReader().read();
    expect(JSON.parse(new TextDecoder().decode(reply.value)).id).toBe(1);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});

test("MCP rejects malformed frames, ignores notification writes and keeps serving", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-mcp-frames-");
  try {
    const notification = { jsonrpc: "2.0", method: "tools/call",
      params: { name: "memory_add", arguments: { claim: "must never be saved" } } };
    const child = Bun.spawnSync({
      cmd: [process.execPath, cli, "mcp"],
      env: { ...process.env, BRAIN_HOME: home },
      stdin: Buffer.from(["{", "null", JSON.stringify(notification),
        JSON.stringify({ ...notification, id: 0, params: { name: "memory_add", arguments: [] } }),
        ...[{ evidence: [123] }, { confidence: 2 }, { threadId: false }].map((invalid, i) =>
          JSON.stringify({ ...notification, id: i + 1, params: {
            name: "memory_add", arguments: { claim: "must never be saved", ...invalid },
          } })),
        JSON.stringify({ jsonrpc: "2.0", id: "alive", method: "ping" })].join("\n")),
    });
    expect(child.exitCode).toBe(0);
    const replies = child.stdout.toString().trim().split("\n").map(line => JSON.parse(line));
    expect(replies.map(r => r.error?.code ?? r.id)).toEqual([-32700, -32600, -32602, 1, 2, 3, "alive"]);
    for (const reply of replies.slice(3, 6)) expect(reply.result.isError).toBe(true);
    expect(await Bun.file(join(home, "index.db")).exists()).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(!process.env.BRAIN_MODEL_CACHE)("MCP recalls paraphrases across restarts", () => {
  const home = mkdtempSync("/tmp/opencode/brain-semantic-");
  try {
    run(home, "init");
    run(home, "add", "My automobile needs new tires");
    const request = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "memory_search", arguments: { query: "car wheels" } },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = Bun.spawnSync({
        cmd: [process.execPath, cli, "mcp"],
        env: { ...process.env, BRAIN_HOME: home, BRAIN_VECTORS: "on" },
        stdin: Buffer.from(request + "\n"),
      });
      expect(JSON.parse(child.stdout.toString()).result.content[0].text).toContain("automobile");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

function run(home: string, ...args: string[]): string {
  const result = Bun.spawnSync({
    cmd: [process.execPath, cli, ...args],
    env: { ...process.env, BRAIN_HOME: home, BRAIN_VECTORS: "off" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

test("mcp speaks JSON-RPC and exposes memory tools", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-mcp-");
  try {
    run(home, "init");
    run(home, "add", "User's name is Imran", "--kind", "fact");
    run(home, "entity", "add", "Deborah Fashidah", "--type", "person", "--alias", "Deb");
    run(home, "thread", "new", "PayProof", "--goal", "ship checkout", "--next", "finish footer");

    const child = Bun.spawn({
      cmd: [process.execPath, cli, "mcp"],
      env: { ...process.env, BRAIN_HOME: home, BRAIN_VECTORS: "off" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n` +
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n` +
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "Imran" } },
        })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "memory_add", arguments: { claim: "User prefers dark mode" } },
        })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "memory_entity", arguments: { ref: "Deb" } },
        })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "memory_thread", arguments: {} },
        })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "nope", arguments: {} },
        })}\n` +
        `${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "resources/list" })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "resources/read",
          params: { uri: "brain://briefing" },
        })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "resources/read",
          params: { uri: "brain://missing" },
        })}\n`,
    );
    child.stdin.end();
    const output = await new Response(child.stdout).text();
    await child.exited;
    const messages = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);
    const byId = (id: number) => {
      const message = messages.find(entry => entry.id === id);
      if (!message) throw new Error(`Missing MCP response ${id}`);
      return message;
    };

    expect(byId(1).result.serverInfo.name).toBe("brain");
    expect(byId(2).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "memory_search",
      "memory_context",
      "memory_read",
      "memory_thread",
      "memory_entity",
      "memory_add",
      "memory_feedback",
      "memory_graph",
    ]);
    expect(byId(3).result.content[0].text).toContain("User's name is Imran");
    expect(byId(4).result.content[0].text).toContain("created eng_");
    expect(byId(5).result.content[0].text).toContain("Deborah Fashidah");
    expect(byId(5).result.content[0].text).toContain("aliases");
    expect(byId(6).result.content[0].text).toContain("PayProof");
    expect(byId(6).result.content[0].text).toContain("finish footer");
    expect(byId(7).result.isError).toBe(true);
    expect(byId(8).result.resources[0].uri).toBe("brain://briefing");
    expect(byId(9).result.contents[0].text).toContain("briefing");
    expect(byId(10).error.code).toBe(-32602);

    const search = run(home, "search", "dark mode", "--kind", "engram", "--json");
    expect(search).toContain("User prefers dark mode");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
