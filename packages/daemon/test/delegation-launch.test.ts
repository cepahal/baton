import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSpawnSpec } from "../src/delegation.js";

describe("resolveSpawnSpec", () => {
  it("leaves POSIX commands and Windows .exe/.com untouched", () => {
    expect(resolveSpawnSpec("/usr/local/bin/claude", ["-p", "hi"], "darwin")).toEqual({
      command: "/usr/local/bin/claude",
      args: ["-p", "hi"],
      windowsVerbatimArguments: false,
    });
    expect(resolveSpawnSpec("C:\\bin\\codex.exe", ["exec", "-"], "win32")).toEqual({
      command: "C:\\bin\\codex.exe",
      args: ["exec", "-"],
      windowsVerbatimArguments: false,
    });
  });

  it("wraps Windows .cmd and .bat shims with cmd.exe /d /s /c and escaping", () => {
    const spec = resolveSpawnSpec(
      "C:\\Users\\My Name\\AppData\\Roaming\\npm\\opencode.cmd",
      ["run", "--title", 'hello "world" & foo', "plain"],
      "win32",
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    );
    expect(spec.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(spec.windowsVerbatimArguments).toBe(true);
    expect(spec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    const cmdLine = spec.args[3] ?? "";
    expect(cmdLine).toContain("opencode.cmd");
    expect(cmdLine).toContain("hello");
    expect(cmdLine).toContain("world");
  });

  it("wraps Windows .ps1 scripts with powershell.exe -NoProfile -ExecutionPolicy Bypass -File", () => {
    const spec = resolveSpawnSpec(
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.ps1",
      ["run", "--title", "test task"],
      "win32",
    );
    expect(spec).toEqual({
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.ps1",
        "run",
        "--title",
        "test task",
      ],
      windowsVerbatimArguments: false,
    });
  });

  it.skipIf(process.platform !== "win32")(
    "actually executes a Windows .cmd shim with spaced path and special characters",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "baton cmd test "));
      const shim = join(dir, "echo-args.cmd");
      writeFileSync(
        shim,
        `@echo off\r\nnode -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
      );
      try {
        const values = [
          "alpha beta",
          "a&b|c",
          'say "hi"',
          "%USERPROFILE%",
          "%PATH:;=&%",
          "100%",
          "wow!",
          "a^b",
          "^",
          '"',
          "&",
          "|",
          "<>",
          "(x)",
          "trailing\\",
          'q\\"x',
          "  spaced  out  ",
        ];
        const spec = resolveSpawnSpec(shim, values, "win32");
        const stdout = await new Promise<string>((resolve, reject) => {
          const child = spawn(spec.command, spec.args, {
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
          });
          let out = "";
          let err = "";
          child.once("error", reject);
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            out += chunk;
          });
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            err += chunk;
          });
          child.once("close", (code) => {
            if (code === 0) resolve(out.trim());
            else reject(new Error(`exit ${code}: ${err || out}`));
          });
        });
        expect(JSON.parse(stdout)).toEqual(values);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
