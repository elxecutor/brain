import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cli = join(import.meta.dir, "../../cli/src/main.ts");

function runConfig(home: string, config: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, cli, "mcp-config", ...args],
    env: { ...process.env, BRAIN_HOME: home, OPENCODE_CONFIG: config },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("mcp-config --write merges the brain server and preserves the rest", () => {
  const home = mkdtempSync("/tmp/opencode/brain-mcp-config-test-");
  const config = join(home, "opencode.json");
  try {
    writeFileSync(
      config,
      JSON.stringify({ mcp: { servers: { other: { type: "local", command: ["true"] } } }, autoupdate: false }, null, 2),
    );

    const first = runConfig(home, config, "--write");
    expect(first.exitCode).toBe(0);
    const parsed = JSON.parse(readFileSync(config, "utf8"));
    expect(parsed.autoupdate).toBe(false);
    expect(Object.keys(parsed.mcp.servers).sort()).toEqual(["brain", "other"]);
    expect(parsed.mcp.servers.brain.environment.BRAIN_HOME).toBe(home);
    expect(parsed.mcp.servers.brain.enabled).toBe(true);

    const second = runConfig(home, config, "--write");
    expect(second.exitCode).toBe(0);
    expect(second.stdout.toString()).toContain("already configured");
    expect(readdirSync(home).filter((name) => name.includes(".bak-"))).toHaveLength(1);

    parsed.mcp.servers.brain.environment.BRAIN_HOME = "/old";
    writeFileSync(config, `${JSON.stringify(parsed, null, 2)}\n`);
    const refused = runConfig(home, config, "--write");
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain("pass --force");

    const forced = runConfig(home, config, "--write", "--force");
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(config, "utf8")).mcp.servers.brain.environment.BRAIN_HOME).toBe(home);
    expect(readdirSync(home).filter((name) => name.includes(".bak-"))).toHaveLength(2);

    const missing = join(home, "nested", "opencode.json");
    const created = runConfig(home, missing, "--write");
    expect(created.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(missing, "utf8")).mcp.servers.brain.enabled).toBe(true);

    writeFileSync(config, "{ not json");
    const broken = runConfig(home, config, "--write");
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stderr.toString()).toContain("cannot parse");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
