import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const cli = join(import.meta.dir, "../../cli/src/main.ts");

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
