import { describe, expect, it, vi } from "vitest";
import {
  type FsProbe,
  locateAgentCommands,
  resetLoginShellPathCache,
  resolveLoginShellPath,
} from "../src/agent-locate.js";

function memoryFs(files: readonly string[], dirs: readonly string[] = []): FsProbe {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const fileSet = new Set(files.map(norm));
  const dirSet = new Set(dirs.map(norm));
  // Infer parent directories from files and dirs.
  for (const entry of [...fileSet, ...dirSet]) {
    let idx = entry.lastIndexOf("/");
    while (idx > 0) {
      const parent = entry.slice(0, idx);
      dirSet.add(parent);
      idx = parent.lastIndexOf("/");
    }
  }
  return {
    isFile(path) {
      return fileSet.has(norm(path));
    },
    isDirectory(path) {
      return dirSet.has(norm(path));
    },
    readDir(path) {
      const target = norm(path);
      const children = new Set<string>();
      for (const entry of [...fileSet, ...dirSet]) {
        if (entry.startsWith(`${target}/`)) {
          const rest = entry.slice(target.length + 1);
          const first = rest.split("/")[0];
          if (first) children.add(first);
        }
      }
      return [...children];
    },
  };
}

describe("agent-locate", () => {
  it("finds Codex sandbox binary and WindowsApps aliases while ignoring desktop helpers", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "C:\\Windows\\System32",
      PATHEXT: ".COM;.EXE;.BAT;.CMD;.PS1",
      USERPROFILE: "C:\\Users\\dev",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    };
    const fs = memoryFs(
      [
        "C:\\Users\\dev\\.codex\\.sandbox-bin\\codex.exe",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\codex-chrome-native-host.exe",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\codex-core-command-runner.exe",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\claude-ssh-askpass.exe",
        "C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.ps1",
      ],
      [
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_123",
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\Claude_abc",
        "C:\\Users\\dev\\AppData\\Local\\Programs\\cursor",
      ],
    );

    const found = locateAgentCommands(env, "win32", fs);
    expect(found.commands.codex).toBe("C:\\Users\\dev\\.codex\\.sandbox-bin\\codex.exe");
    expect(found.commands.opencode).toBe("C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd");
    expect(found.commands.claude).toBeUndefined();
    expect(found.commands.agent).toBeUndefined();
    expect(found.commands["cursor-agent"]).toBeUndefined();
    expect(found.desktopApps).toEqual(["claude-code", "cursor"]);
  });

  it("finds Codex via WindowsApps codex*.exe alias and prefers .exe over .cmd/.ps1", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "C:\\Tools",
      PATHEXT: ".PS1;.CMD;.EXE",
      USERPROFILE: "C:\\Users\\dev",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    };
    const fs = memoryFs([
      "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe",
      "C:\\Users\\dev\\AppData\\Local\\cursor-agent\\cursor-agent.exe",
      "C:\\Tools\\amp.ps1",
      "C:\\Tools\\amp.cmd",
      "C:\\Tools\\amp.exe",
    ]);

    const found = locateAgentCommands(env, "win32", fs);
    expect(found.commands.codex).toBe(
      "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe",
    );
    expect(found.commands["cursor-agent"]).toBe(
      "C:\\Users\\dev\\AppData\\Local\\cursor-agent\\cursor-agent.exe",
    );
    expect(found.commands.amp).toBe("C:\\Tools\\amp.exe");
    expect(found.desktopApps).toEqual([]);
  });

  it("probes macOS GUI daemon paths including nvm latest and bundled apps", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: "/Users/dev",
    };
    const fs = memoryFs(
      [
        "/opt/homebrew/bin/codex",
        "/Users/dev/.nvm/versions/node/v20.11.0/bin/opencode",
        "/Users/dev/.nvm/versions/node/v22.14.0/bin/opencode",
        "/Users/dev/.bun/bin/amp",
        "/Users/dev/.local/bin/claude",
      ],
      ["/Applications/Cursor.app", "/Applications/Claude.app"],
    );

    const found = locateAgentCommands(env, "darwin", fs);
    expect(found.commands.codex).toBe("/opt/homebrew/bin/codex");
    expect(found.commands.opencode).toBe("/Users/dev/.nvm/versions/node/v22.14.0/bin/opencode");
    expect(found.commands.amp).toBe("/Users/dev/.bun/bin/amp");
    expect(found.commands.claude).toBe("/Users/dev/.local/bin/claude");
    expect(found.desktopApps).toEqual(["cursor"]);
  });

  it("probes Linux paths including npm-global, nvm, and snap", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/dev",
    };
    const fs = memoryFs([
      "/home/dev/.npm-global/bin/claude",
      "/home/dev/.nvm/versions/node/v22.2.0/bin/codex",
      "/snap/bin/ollama",
    ]);

    const found = locateAgentCommands(env, "linux", fs);
    expect(found.commands.claude).toBe("/home/dev/.npm-global/bin/claude");
    expect(found.commands.codex).toBe("/home/dev/.nvm/versions/node/v22.2.0/bin/codex");
    expect(found.commands.ollama).toBe("/snap/bin/ollama");
  });

  it("prioritizes BATON_*_BINARY overrides over discovered paths", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/dev",
      BATON_CODEX_BINARY: "/custom/my-codex",
      BATON_CURSOR_BINARY: "/custom/my-cursor",
    };
    const fs = memoryFs(["/custom/my-codex", "/custom/my-cursor", "/home/dev/.local/bin/codex"]);

    const found = locateAgentCommands(env, "linux", fs);
    expect(found.commands.codex).toBe("/custom/my-codex");
    expect(found.commands.agent).toBe("/custom/my-cursor");
  });

  it("resolves login-shell PATH once asynchronously on POSIX and skips Windows", async () => {
    resetLoginShellPathCache();
    const runShell = vi.fn(async () => "/custom/bin:/usr/local/bin:/usr/bin");

    expect(await resolveLoginShellPath({ SHELL: "/bin/zsh" }, "win32", runShell)).toBeUndefined();
    expect(runShell).not.toHaveBeenCalled();

    const first = await resolveLoginShellPath({ SHELL: "/bin/zsh" }, "darwin", runShell);
    const second = await resolveLoginShellPath({ SHELL: "/bin/zsh" }, "darwin", runShell);
    expect(first).toBe("/custom/bin:/usr/local/bin:/usr/bin");
    expect(second).toBe(first);
    expect(runShell).toHaveBeenCalledTimes(1);
    resetLoginShellPathCache();
  });
});
