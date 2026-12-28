import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { addEngram, openBrain } from "../core/src/index.js";

const root = resolve(import.meta.dir, "..");
const home = mkdtempSync(join(tmpdir(), "brain-live-"));
const marker = crypto.randomUUID();
const db = openBrain(home);
addEngram(db, { claim: `Maple verification ${marker}` });
db.close();
let seen = false;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const body = await req.text();
    if (body.includes(marker)) seen = true;
    const claude = req.url.includes("/messages");
    const data = claude ? [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") :
      `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "test",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    return new Response(data, { headers: { "Content-Type": "text/event-stream" } });
  },
});
try {
  const url = server.url.origin;
  const config = {
    plugins: [join(root, "adapters/opencode-v2")],
    model: "fixture/test",
    providers: { fixture: { env: ["FIXTURE_KEY"], package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `${url}/v1` }, models: { test: { modelID: "test" } } } },
  };
  await Bun.write(join(home, "opencode.json"), JSON.stringify(config));
  const settings = { hooks: { UserPromptSubmit: [{ hooks: [{
    type: "command", command: `bun "${join(root, "adapters/claude.ts")}"`,
  }] }] } };
  await Bun.write(join(home, "settings.json"), JSON.stringify(settings));
  for (const [client, command] of [
    ["OpenCode", ["opencode", "run", "--standalone", "-m", "fixture/test", "Maple"]],
    ["Claude Code", [process.env.CLAUDE_BIN || "claude", "-p", "--settings", join(home, "settings.json"),
      "--model", "claude-sonnet-4-6", "Maple"]],
  ] as const) {
    seen = false;
    const child = Bun.spawn([...command], {
      cwd: home, env: {
        HOME: home, PATH: process.env.PATH, BRAIN_HOME: home, BRAIN_VECTORS: "off",
        FIXTURE_KEY: "test", ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "test",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
      },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30000,
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    console.log(client, { seen, code });
    if (!seen || code !== 0) {
      console.error((err + out).slice(-1000));
      process.exitCode = 1;
    }
  }
} finally {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
}
