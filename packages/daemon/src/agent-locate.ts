import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export type DesktopAppBackend = "claude-code" | "codex" | "cursor";

export type FsProbe = {
  isFile(path: string): boolean;
  isDirectory(path: string): boolean;
  readDir(path: string): string[];
};

export type AgentLocateResult = {
  /** Map of canonical CLI name to resolved absolute file path. */
  commands: Record<string, string>;
  /** Backends whose desktop app/IDE was found without a usable CLI. */
  desktopApps: DesktopAppBackend[];
};

export const CLI_COMMANDS = [
  "claude",
  "codex",
  "agy",
  "agent",
  "cursor-agent",
  "amp",
  "opencode",
  "ollama",
] as const;

export const defaultFsProbe: FsProbe = {
  isFile(path: string): boolean {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  isDirectory(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  readDir(path: string): string[] {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
};

const WINDOWS_EXT_PRIORITY = [".exe", ".com", ".cmd", ".bat", ".ps1"];
const CODEX_IGNORED_ALIASES = new Set([
  "codex-chrome-native-host.exe",
  "codex-core-command-runner.exe",
]);

function pathOps(platform: NodeJS.Platform) {
  return platform === "win32" ? win32 : posix;
}

function userHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return env.USERPROFILE || env.HOME || homedir();
  }
  return env.HOME || homedir();
}

function compareSemverDesc(a: string, b: string): number {
  const parse = (value: string) =>
    value
      .replace(/^v/, "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function nvmBinDirs(home: string, platform: NodeJS.Platform, fs: FsProbe): string[] {
  const p = pathOps(platform);
  const nodeVersionsDir = p.join(home, ".nvm", "versions", "node");
  const versions = fs.readDir(nodeVersionsDir).sort(compareSemverDesc);
  const latest = versions[0];
  return latest ? [p.join(nodeVersionsDir, latest, "bin")] : [];
}

function uniqueDirs(dirs: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of dirs) {
    const dir = raw.trim();
    if (!dir) continue;
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(dir);
  }
  return result;
}

let cachedLoginShellPath: string | undefined;
let loginShellResolved = false;
let loginShellInFlight: Promise<string | undefined> | undefined;

export function getCachedLoginShellPath(): string | undefined {
  return cachedLoginShellPath;
}

export function resetLoginShellPathCache(): void {
  cachedLoginShellPath = undefined;
  loginShellResolved = false;
  loginShellInFlight = undefined;
}

function defaultRunLoginShell(shell: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      shell,
      ["-lc", 'printf %s "$PATH"'],
      { encoding: "utf8", timeout: 2500, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout.trim());
      },
    );
  });
}

/**
 * Resolves the user's login-shell PATH once asynchronously on macOS/Linux so
 * GUI-launched daemons inherit Homebrew, nvm, npm, bun, and ~/.local/bin.
 */
export function resolveLoginShellPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  runShell: (shell: string) => Promise<string> = defaultRunLoginShell,
): Promise<string | undefined> {
  if (platform !== "darwin" && platform !== "linux") return Promise.resolve(undefined);
  if (loginShellResolved) return Promise.resolve(cachedLoginShellPath);
  if (loginShellInFlight) return loginShellInFlight;
  const shell = env.SHELL || "/bin/sh";
  loginShellInFlight = runShell(shell)
    .then((output) => {
      const value = output.trim();
      cachedLoginShellPath = value || undefined;
      return cachedLoginShellPath;
    })
    .catch(() => {
      cachedLoginShellPath = undefined;
      return undefined;
    })
    .finally(() => {
      loginShellResolved = true;
      loginShellInFlight = undefined;
    });
  return loginShellInFlight;
}

export function candidateDirectories(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fs: FsProbe = defaultFsProbe,
  extraPath = platform === "darwin" || platform === "linux" ? cachedLoginShellPath : undefined,
): string[] {
  const p = pathOps(platform);
  const sep = platform === "win32" ? ";" : ":";
  const pathValue = env.PATH ?? env.Path ?? "";
  const home = userHome(env, platform);
  const dirs: string[] = [...pathValue.split(sep), ...(extraPath ? extraPath.split(sep) : [])];

  if (platform === "win32") {
    const appData = env.APPDATA ?? p.join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA ?? p.join(home, "AppData", "Local");
    dirs.push(
      p.join(home, ".local", "bin"),
      p.join(appData, "npm"),
      p.join(localAppData, "cursor-agent"),
      p.join(localAppData, "agy", "bin"),
      p.join(localAppData, "Microsoft", "WindowsApps"),
      p.join(home, ".codex", ".sandbox-bin"),
      p.join(home, ".codex", "bin"),
      p.join(home, ".codex"),
      p.join(home, ".cursor", "bin"),
      p.join(home, ".cursor"),
      p.join(home, ".bun", "bin"),
      p.join(home, ".opencode", "bin"),
    );
    const programsDir = p.join(localAppData, "Programs");
    for (const entry of fs.readDir(programsDir)) {
      const child = p.join(programsDir, entry);
      dirs.push(child, p.join(child, "bin"));
    }
    return uniqueDirs(dirs, platform);
  }

  if (platform === "darwin") {
    dirs.push(
      "/opt/homebrew/bin",
      "/usr/local/bin",
      p.join(home, ".local", "bin"),
      p.join(home, ".npm-global", "bin"),
      p.join(home, ".bun", "bin"),
      ...nvmBinDirs(home, platform, fs),
    );
    for (const appsRoot of ["/Applications", p.join(home, "Applications")]) {
      for (const entry of fs.readDir(appsRoot)) {
        if (!entry.endsWith(".app")) continue;
        const appPath = p.join(appsRoot, entry);
        dirs.push(
          p.join(appPath, "Contents", "Resources", "app", "bin"),
          p.join(appPath, "Contents", "Resources"),
        );
      }
    }
    return uniqueDirs(dirs, platform);
  }

  // Linux (and other POSIX fallbacks)
  dirs.push(
    p.join(home, ".local", "bin"),
    "/usr/local/bin",
    p.join(home, ".npm-global", "bin"),
    p.join(home, ".bun", "bin"),
    ...nvmBinDirs(home, platform, fs),
    "/snap/bin",
    "/var/lib/snapd/snap/bin",
  );
  return uniqueDirs(dirs, platform);
}

function orderedWindowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.PS1")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  const rank = (ext: string) => {
    const idx = WINDOWS_EXT_PRIORITY.indexOf(ext);
    return idx === -1 ? WINDOWS_EXT_PRIORITY.length : idx;
  };
  const unique = [...new Set([...raw, ...WINDOWS_EXT_PRIORITY])];
  return unique.sort((a, b) => rank(a) - rank(b));
}

function findInDirectory(
  directory: string,
  command: string,
  platform: NodeJS.Platform,
  winExts: readonly string[],
  fs: FsProbe,
): string | undefined {
  const p = pathOps(platform);
  if (platform !== "win32") {
    const candidate = p.join(directory, command);
    return fs.isFile(candidate) ? candidate : undefined;
  }

  const entries = fs.readDir(directory);
  if (entries.length === 0) {
    // Fallback when readDir returns empty (e.g. non-listable dir or minimal probe).
    for (const ext of winExts) {
      for (const variant of [ext, ext.toUpperCase()]) {
        const candidate = p.join(directory, command + variant);
        if (fs.isFile(candidate)) return candidate;
      }
    }
    return undefined;
  }

  const byLower = new Map<string, string>();
  for (const entry of entries) byLower.set(entry.toLowerCase(), entry);
  const lowerCmd = command.toLowerCase();
  for (const ext of winExts) {
    const actual = byLower.get(lowerCmd + ext);
    if (actual) {
      const candidate = p.join(directory, actual);
      if (fs.isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function findWindowsCodexAlias(
  env: NodeJS.ProcessEnv,
  home: string,
  fs: FsProbe,
): string | undefined {
  const localAppData = env.LOCALAPPDATA ?? win32.join(home, "AppData", "Local");
  const windowsApps = win32.join(localAppData, "Microsoft", "WindowsApps");
  const entries = fs.readDir(windowsApps);
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (CODEX_IGNORED_ALIASES.has(lower)) continue;
    if (
      /^codex(?:-[\w.-]+)?\.exe$/i.test(entry) &&
      !/desktop|helper|proxy|askpass|runner|native-host/i.test(entry)
    ) {
      const candidate = win32.join(windowsApps, entry);
      if (fs.isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveCommandPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fs: FsProbe = defaultFsProbe,
  dirs?: readonly string[],
): string | undefined {
  const searchDirs = dirs ?? candidateDirectories(env, platform, fs);
  const winExts = platform === "win32" ? orderedWindowsExtensions(env) : [];
  for (const directory of searchDirs) {
    const found = findInDirectory(directory, command, platform, winExts, fs);
    if (found) return found;
  }
  if (!dirs && platform === "win32" && command === "codex") {
    return findWindowsCodexAlias(env, userHome(env, platform), fs);
  }
  return undefined;
}

function detectDesktopApps(
  commands: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fs: FsProbe,
): DesktopAppBackend[] {
  const p = pathOps(platform);
  const home = userHome(env, platform);
  const missing: DesktopAppBackend[] = [];

  if (!commands.claude) {
    let found = false;
    if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA ?? p.join(home, "AppData", "Local");
      const windowsApps = p.join(localAppData, "Microsoft", "WindowsApps");
      found =
        fs.isFile(p.join(windowsApps, "claude-desktop.exe")) ||
        fs.readDir(windowsApps).some((entry) => entry.toLowerCase().startsWith("claude_")) ||
        fs.isDirectory(p.join(localAppData, "AnthropicClaude")) ||
        fs.isDirectory(p.join(localAppData, "Programs", "Claude"));
    } else if (platform === "darwin") {
      found =
        fs.isDirectory("/Applications/Claude.app") ||
        fs.isDirectory(p.join(home, "Applications", "Claude.app"));
    }
    if (found) missing.push("claude-code");
  }

  if (!commands.codex) {
    let found = false;
    if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA ?? p.join(home, "AppData", "Local");
      const windowsApps = p.join(localAppData, "Microsoft", "WindowsApps");
      found =
        fs.readDir(windowsApps).some((entry) => entry.toLowerCase().startsWith("openai.codex_")) ||
        fs.isDirectory(p.join(localAppData, "Programs", "Codex"));
    } else if (platform === "darwin") {
      found =
        fs.isDirectory("/Applications/Codex.app") ||
        fs.isDirectory(p.join(home, "Applications", "Codex.app"));
    }
    if (found) missing.push("codex");
  }

  if (!commands.agent && !commands["cursor-agent"]) {
    let found = false;
    if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA ?? p.join(home, "AppData", "Local");
      const programsDir = p.join(localAppData, "Programs");
      found =
        fs.isDirectory(p.join(programsDir, "cursor")) ||
        fs.isDirectory(p.join(programsDir, "Cursor")) ||
        fs.isFile(p.join(programsDir, "cursor", "Cursor.exe"));
    } else if (platform === "darwin") {
      found =
        fs.isDirectory("/Applications/Cursor.app") ||
        fs.isDirectory(p.join(home, "Applications", "Cursor.app"));
    }
    if (found) missing.push("cursor");
  }

  return missing;
}

export function locateAgentCommands(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fs: FsProbe = defaultFsProbe,
): AgentLocateResult {
  const overrides: Partial<Record<(typeof CLI_COMMANDS)[number], string | undefined>> = {
    claude: env.BATON_CLAUDE_BINARY,
    codex: env.BATON_CODEX_BINARY,
    agent: env.BATON_CURSOR_BINARY,
    amp: env.BATON_AMP_BINARY,
    opencode: env.BATON_OPENCODE_BINARY,
    agy: env.BATON_ANTIGRAVITY_BINARY,
    ollama: env.BATON_OLLAMA_BINARY,
  };
  const dirs = candidateDirectories(env, platform, fs);
  const commands: Record<string, string> = {};

  for (const name of CLI_COMMANDS) {
    const override = overrides[name];
    if (override) {
      if (fs.isFile(override)) {
        commands[name] = override;
        continue;
      }
      const resolvedOverride = resolveCommandPath(override, env, platform, fs, dirs);
      if (resolvedOverride) {
        commands[name] = resolvedOverride;
        continue;
      }
    }
    const resolved =
      resolveCommandPath(name, env, platform, fs, dirs) ??
      (platform === "win32" && name === "codex"
        ? findWindowsCodexAlias(env, userHome(env, platform), fs)
        : undefined);
    if (resolved) commands[name] = resolved;
  }

  return {
    commands,
    desktopApps: detectDesktopApps(commands, env, platform, fs),
  };
}
