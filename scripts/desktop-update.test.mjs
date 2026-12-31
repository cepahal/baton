import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "..");
const powershell = (args, env = {}) =>
  spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args],
    {
      encoding: "utf8",
      env: { ...process.env, ...env },
    },
  );

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "baton-desktop-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the desktop build", () => {
  it("waits out a first start on a new PC, where virus scanning slows the service", () => {
    const app = readFileSync(join(repo, "desktop/Baton.cs"), "utf8");
    const seconds = Number(app.match(/FirstStartSeconds = (\d+);/)?.[1]);
    expect(seconds).toBeGreaterThanOrEqual(120);
    expect(app).toContain("TotalSeconds > FirstStartSeconds || process.HasExited");
  });

  it("does not take tar from PATH, where Git hooks put one that rejects drive letters", () => {
    const script = readFileSync(join(repo, "desktop/build.ps1"), "utf8");
    expect(script).toContain("System32\\tar.exe");
    expect(script).not.toMatch(/^\s*tar\s/m);
  });
});

describe.runIf(process.platform === "win32")("on Windows", () => {
  it("records a failed update in update.log", () => {
    for (const folder of ["scripts", "desktop", "local"]) mkdirSync(join(dir, folder));
    copyFileSync(join(repo, "scripts/update-local.ps1"), join(dir, "scripts/update-local.ps1"));
    writeFileSync(join(dir, "desktop/build.ps1"), 'throw "Could not extract WebView2 SDK."\n');
    const run = powershell(
      ["-File", join(dir, "scripts/update-local.ps1"), "-Only", "baton", "-Quiet"],
      { LOCALAPPDATA: join(dir, "local"), TEMP: dir, TMP: dir },
    );
    expect(run.status).toBe(1);
    expect(readFileSync(join(dir, "local/baton/update.log"), "utf8")).toMatch(
      /\[ERROR\] Update failed.*Could not extract WebView2 SDK\./,
    );
  }, 30_000);

  it("reads why this daemon stopped, ignoring other runs", () => {
    const log = join(dir, "daemon.log");
    const fatal = (pid, message) =>
      JSON.stringify({ level: 60, time: 1, pid, err: { message }, msg: "baton could not start" });
    writeFileSync(
      log,
      [fatal(42, "written by a newer version of Baton"), "{broken", fatal(7, "port in use")].join(
        "\n",
      ),
    );
    const source = join(repo, "desktop/DaemonLog.cs");
    const read = powershell([
      "-Command",
      `Add-Type -Path '${source}' -ReferencedAssemblies System.Web.Extensions; [BatonDesktop.DaemonLog]::FatalMessage('${log}', 42); "none:" + [BatonDesktop.DaemonLog]::FatalMessage('${log}', 9)`,
    ]);
    expect(read.stdout.trim().split(/\r?\n/)).toEqual([
      "written by a newer version of Baton",
      "none:",
    ]);
  }, 30_000);
});
