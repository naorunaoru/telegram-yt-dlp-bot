import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

function runUpdater(level?: string, pipExit = 0, upgraded = false) {
  const bin = mkdtempSync(join(tmpdir(), "downloader-logging-"));
  try {
    const commands = {
      "yt-dlp": upgraded ? 'if [ -f "$MARKER" ]; then echo 2.0; else echo 1.0; fi' : "echo 1.0",
      "gallery-dl": "echo 1.0",
      wget: `echo '{"version":"1.0"}'`,
      pip: `case " $* " in *" -q "*|*" -qq "*) ;; *) echo 'pip details';; esac
if [ ${pipExit} -ne 0 ]; then echo 'pip update failed' >&2; exit ${pipExit}; fi
touch "$MARKER"`,
    };
    for (const [name, body] of Object.entries(commands)) {
      const path = join(bin, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o700);
    }
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MARKER: join(bin, "updated"), LOG_LEVEL: level };
    return spawnSync("sh", ["scripts/update-downloaders.sh"], { env, encoding: "utf8" });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

it("runs the yt-dlp extras install without logging a routine no-op check by default", () => {
  const result = runUpdater();
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
});

it("keeps full updater diagnostics at verbose", () => {
  const result = runUpdater("verbose");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Starting downloader update check");
  expect(result.stdout).toContain("pip details");
});

it.each([undefined, "warn", "error"])("keeps installer failures visible at %s", (level) => {
  const result = runUpdater(level, 12);
  expect(result.status).toBe(12);
  expect(result.stderr).toContain("pip update failed");
});

it("logs only the version change during a real upgrade at info", () => {
  const result = runUpdater("info", 0, true);
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split("\n")).toEqual([expect.stringContaining("Updated yt-dlp: 1.0 -> 2.0")]);
});

it.each(["warn", "error"])("suppresses version changes at %s", (level) => {
  const result = runUpdater(level, 0, true);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
});
