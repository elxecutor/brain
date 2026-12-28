import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const cli = join(import.meta.dir, "../../cli/src/main.ts");

function runUnit(home: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, cli, "unit", ...args],
    env: { ...process.env, BRAIN_HOME: home, XDG_CONFIG_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("unit prints a systemd user unit and installs it explicitly", () => {
  const home = mkdtempSync("/tmp/opencode/brain-unit-test-");
  try {
    const printed = runUnit(home, "--ingest-every", "600");
    expect(printed.exitCode).toBe(0);
    const text = printed.stdout.toString();
    expect(text).toContain("[Service]");
    expect(text).toContain("ExecStart=");
    expect(text).toContain(`BRAIN_HOME=${home}`);
    expect(text).toContain("BRAIN_INGEST_EVERY_SECONDS=600");
    expect(text).toContain("WantedBy=default.target");

    const target = join(home, "systemd", "user", "brain.service");
    const installed = runUnit(home, "--install");
    expect(installed.exitCode).toBe(0);
    expect(existsSync(target)).toBe(true);

    const again = runUnit(home, "--install");
    expect(again.exitCode).not.toBe(0);
    expect(again.stderr.toString()).toContain("already exists");

    const forced = runUnit(home, "--install", "--force");
    expect(forced.exitCode).toBe(0);

    const json = JSON.parse(runUnit(home, "--json").stdout.toString());
    expect(json.unit).toContain("ExecStart=");
    expect(json.unit).not.toContain("BRAIN_INGEST_EVERY_SECONDS");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
