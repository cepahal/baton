import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

const PACKAGES_KEY =
  "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
const PACKAGE_FOLDER = /^openai\.codex_([\d.]+)_/i;
const CACHE_MS = 30_000;

let cache: { at: number; roots: string[] } | undefined;

export function parseCodexStoreRoots(output: string): string[] {
  const found: { root: string; version: string }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const root = /^\s+PackageRootFolder\s+REG_SZ\s+(.+?)\s*$/.exec(line)?.[1];
    const version = root ? PACKAGE_FOLDER.exec(win32.basename(root))?.[1] : undefined;
    if (root && version) found.push({ root, version });
  }
  return found
    .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }))
    .map((entry) => entry.root);
}

export function codexStoreRoots(env: NodeJS.ProcessEnv): string[] {
  const windows = env.SystemRoot ?? env.SYSTEMROOT;
  if (process.platform !== "win32" || !windows) return [];
  if (cache && Date.now() - cache.at < CACHE_MS && cache.roots.every((root) => existsSync(root)))
    return cache.roots;
  let roots: string[] = [];
  try {
    const reg = win32.join(windows, "System32", "reg.exe");
    const args = ["query", PACKAGES_KEY, "/s", "/f", "OpenAI.Codex_", "/d"];
    roots = parseCodexStoreRoots(
      execFileSync(reg, args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 2500,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  } catch (error) {
    const status = error instanceof Error && "status" in error ? error.status : undefined;
    if (status !== 1) console.warn("Could not look up the Codex Store app:", error);
  }
  cache = { at: Date.now(), roots };
  return roots;
}
