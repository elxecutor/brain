import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const cli = join(import.meta.dir, "../../cli/src/main.ts");

function run(home: string, ...args: string[]): string {
  const result = Bun.spawnSync({
    cmd: [process.execPath, cli, ...args],
    env: { ...process.env, BRAIN_HOME: home },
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
      env: { ...process.env, BRAIN_HOME: home },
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
    const byId = new Map(messages.map((message) => [message.id, message]));

    expect(byId.get(1).result.serverInfo.name).toBe("brain");
    expect(byId.get(2).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "memory_search",
      "memory_context",
      "memory_read",
      "memory_thread",
      "memory_entity",
      "memory_add",
    ]);
    expect(byId.get(3).result.content[0].text).toContain("User's name is Imran");
    expect(byId.get(4).result.content[0].text).toContain("created eng_");
    expect(byId.get(5).result.content[0].text).toContain("Deborah Fashidah");
    expect(byId.get(5).result.content[0].text).toContain("aliases");
    expect(byId.get(6).result.content[0].text).toContain("PayProof");
    expect(byId.get(6).result.content[0].text).toContain("finish footer");
    expect(byId.get(7).result.isError).toBe(true);
    expect(byId.get(8).result.resources[0].uri).toBe("brain://briefing");
    expect(byId.get(9).result.contents[0].text).toContain("briefing");
    expect(byId.get(10).error.code).toBe(-32602);

    const search = run(home, "search", "dark mode", "--kind", "engram", "--json");
    expect(search).toContain("User prefers dark mode");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
