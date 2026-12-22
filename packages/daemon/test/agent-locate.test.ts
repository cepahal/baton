import { describe, expect, it, vi } from "vitest";
import { agentCommand } from "../src/agent-catalog.js";
import {
  type FsProbe,
  locateAgentCommands,
  resetLoginShellPathCache,
  resolveLoginShellPath,
} from "../src/agent-locate.js";
import { parseCodexStoreRoots } from "../src/codex-store.js";

function memoryFs(files: readonly string[], dirs: readonly string[] = []): FsProbe {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const fileSet = new Set(files.map(norm));
  const dirSet = new Set(dirs.map(norm));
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

function codexBundle(dir: string): string[] {
  return ["codex.exe", "codex-code-mode-host.exe", "codex-command-runner.exe"].map(
    (name) => `${dir}\\${name}`,
  );
}

const coldStart: NodeJS.ProcessEnv = {
  PATH: "C:\\Windows\\System32",
  USERPROFILE: "C:\\Users\\dev",
  APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
  LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
};
const bareCopy = "C:\\Users\\dev\\.codex\\.sandbox-bin\\codex.exe";

describe("agent-locate", () => {
  it("skips a codex.exe copied without its helpers for the Store app's CLI", () => {
    const store = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.8310.0_x64__abc";
    const resources = `${store}\\app\\resources`;
    const fs = {
      ...memoryFs([bareCopy, ...codexBundle(resources)]),
      codexStoreRoots: () => [store],
    };

    const found = locateAgentCommands(coldStart, "win32", fs);
    expect(found.commands.codex).toBe(`${resources}\\codex.exe`);
    expect(found.codexProblem).toBeUndefined();
  });

  it("follows a desktop app update into its new hashed folder", () => {
    const bins = "C:\\Users\\dev\\AppData\\Local\\OpenAI\\Codex\\bin";
    const older = codexBundle(`${bins}\\f-0128`);
    const newer = codexBundle(`${bins}\\a-0129`);
    const fs = {
      ...memoryFs([...older, ...newer]),
      modifiedAt: (path: string) => (path.endsWith("a-0129") ? 2 : 1),
    };

    expect(agentCommand("codex", coldStart, "win32", fs)).toBe(`${bins}\\a-0129\\codex.exe`);
  });

  it("accepts a standalone install, whose command runner is beside the bin folder", () => {
    const shown = "C:\\Users\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin";
    const release = "C:\\Users\\dev\\.codex\\packages\\standalone\\releases\\0.129.0";
    const store = "C:\\Store\\OpenAI.Codex_1.0.0.0_x64__abc";
    const fs = {
      ...memoryFs([
        `${shown}\\codex.exe`,
        `${shown}\\codex-code-mode-host.exe`,
        `${release}\\codex-resources\\codex-command-runner.exe`,
        ...codexBundle(`${store}\\app\\resources`),
      ]),
      linkTarget: (path: string) => (path === shown ? `${release}\\bin` : path),
    };

    const env = { ...coldStart, PATH: shown };
    expect(agentCommand("codex", env, "win32", fs)).toBe(`${shown}\\codex.exe`);
  });

  it("uses a release with one helper unless a complete one exists", () => {
    const old = ["C:\\old\\codex.exe", "C:\\old\\codex-command-runner.exe"];
    const env = { ...coldStart, PATH: "C:\\old;C:\\full" };

    expect(agentCommand("codex", env, "win32", memoryFs(old))).toBe("C:\\old\\codex.exe");
    const both = memoryFs([...old, ...codexBundle("C:\\full")]);
    expect(agentCommand("codex", env, "win32", both)).toBe("C:\\full\\codex.exe");
  });

  it("falls back to the desktop app's plugin copy, which has its helpers", () => {
    const plugin = "C:\\Users\\dev\\.codex\\plugins\\.plugin-appserver";
    const fs = memoryFs([bareCopy, ...codexBundle(plugin)]);

    const found = locateAgentCommands(coldStart, "win32", fs);
    expect(found.commands.codex).toBe(`${plugin}\\codex.exe`);
  });

  it("reports the missing helpers when the only codex.exe is a bare copy", () => {
    const found = locateAgentCommands(coldStart, "win32", memoryFs([bareCopy]));
    expect(found.commands.codex).toBeUndefined();
    expect(found.codexProblem).toContain("codex-code-mode-host.exe");
    expect(found.codexProblem).toContain(bareCopy);
  });

  it("finds Codex in any folder on PATH, or where BATON_CODEX_BINARY points", () => {
    const anywhere = "D:\\tools\\my stuff\\cx";
    const fs = memoryFs(codexBundle(anywhere));
    const binary = `${anywhere}\\codex.exe`;

    const onPath = locateAgentCommands({ ...coldStart, PATH: anywhere }, "win32", fs);
    expect(onPath.commands.codex).toBe(binary);
    const named = locateAgentCommands({ ...coldStart, BATON_CODEX_BINARY: binary }, "win32", fs);
    expect(named.commands.codex).toBe(binary);
  });

  it("follows a symlink or a Scoop shim to the folder that has the helpers", () => {
    const real = "E:\\apps\\codex-1";
    const shims = "C:\\Users\\dev\\scoop\\shims";
    const links = "C:\\links";
    const fs = memoryFs([`${shims}\\codex.exe`, `${links}\\codex.exe`, ...codexBundle(real)]);
    const shimmed = {
      ...fs,
      readText: (path: string) =>
        path === `${shims}\\codex.shim` ? `path = "${real}\\codex.exe"\r\n` : undefined,
    };
    const linked = {
      ...fs,
      linkTarget: (path: string) => (path === `${links}\\codex.exe` ? `${real}\\codex.exe` : path),
    };

    for (const [dir, probe] of [
      [shims, shimmed],
      [links, linked],
    ] as const) {
      const found = locateAgentCommands({ ...coldStart, PATH: dir }, "win32", probe);
      expect(found.commands.codex).toBe(`${real}\\codex.exe`);
    }
  });

  it("stops at a broken BATON_CODEX_BINARY instead of using another Codex", () => {
    const fs = memoryFs([bareCopy, ...codexBundle("C:\\good")]);
    for (const override of [bareCopy, "C:\\gone\\codex.exe"]) {
      const env = { ...coldStart, PATH: "C:\\good", BATON_CODEX_BINARY: override };
      const found = locateAgentCommands(env, "win32", fs);
      expect(found.commands.codex).toBeUndefined();
      expect(found.codexProblem).toContain("BATON_CODEX_BINARY");
    }
  });

  it("reads Codex Store folders from reg query output, newest first", () => {
    const root = (name: string) => `C:\\Program Files\\WindowsApps\\${name}`;
    const older = root("OpenAI.Codex_26.999.1.0_x64__abc");
    const newer = root("OpenAI.Codex_26.1215.8310.0_x64__abc");
    const runtime = root("OpenAI.CodexPrimaryRuntime.v26_26.1218.836.0_x64__abc");
    const output = [older, newer, runtime]
      .flatMap((path) => [
        "",
        "HKEY_CURRENT_USER\\Software\\X",
        `    PackageRootFolder    REG_SZ    ${path}`,
      ])
      .concat("End of search: 3 match(es) found.")
      .join("\r\n");

    expect(parseCodexStoreRoots(output)).toEqual([newer, older]);
  });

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
        ...codexBundle("C:\\Users\\dev\\.codex\\.sandbox-bin"),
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
