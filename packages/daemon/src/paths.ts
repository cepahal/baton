import { statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

/** Device and inode of a path, or undefined when it doesn't exist. */
export type FileIdentity = (
  path: string,
) => { dev: number | bigint; ino: number | bigint } | undefined;

const statIdentity: FileIdentity = (path) => {
  try {
    const { dev, ino } = statSync(path);
    return { dev, ino };
  } catch {
    return undefined;
  }
};

const swapCase = (text: string) =>
  [...text].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");

const volumeCaseCache = new Map<string, boolean>();

/**
 * Whether the volume holding `dir` ignores case (the macOS default; APFS can also be formatted
 * case-sensitive). Asks the filesystem: the same path with the case of its last letters toggled
 * names the same inode on a case-insensitive volume, and nothing on a case-sensitive one.
 * Walks up to the nearest existing folder with a letter in its name, and remembers the answer
 * per folder. When nothing can be probed it assumes the default (insensitive), since there a
 * wrong "different file" costs a duplicate tail while a wrong "same file" would drop one.
 */
export function volumeIgnoresCase(dir: string, identity: FileIdentity = statIdentity): boolean {
  const cached = identity === statIdentity ? volumeCaseCache.get(dir) : undefined;
  if (cached !== undefined) return cached;
  let answer = true;
  for (let current = resolve(dir); ; current = dirname(current)) {
    const name = basename(current);
    const real = identity(current);
    if (real && /\p{L}/u.test(name) && swapCase(name) !== name) {
      const toggled = identity(resolve(dirname(current), swapCase(name)));
      answer = toggled !== undefined && toggled.ino === real.ino && toggled.dev === real.dev;
      break;
    }
    if (dirname(current) === current) break;
  }
  if (identity === statIdentity) {
    if (volumeCaseCache.size >= 1024) volumeCaseCache.clear();
    volumeCaseCache.set(dir, answer);
  }
  return answer;
}

/**
 * Whether paths under `anchor` compare case-insensitively on `platform`: always on Windows,
 * on macOS only when the volume really ignores case, never elsewhere.
 */
export function pathsFoldCase(
  platform: NodeJS.Platform,
  anchor: string,
  probe: (dir: string) => boolean = volumeIgnoresCase,
): boolean {
  return platform === "win32" || (platform === "darwin" && probe(anchor));
}

/**
 * Key for a file in maps and the state file. Windows paths compare case-insensitively, and so do
 * macOS paths on a case-insensitive volume (a case-sensitive APFS volume keeps distinct files distinct).
 */
export function fileKey(
  path: string,
  platform: NodeJS.Platform = process.platform,
  probe?: (dir: string) => boolean,
): string {
  const abs = resolve(path);
  return pathsFoldCase(platform, dirname(abs), probe) ? abs.toLowerCase() : abs;
}

export const isTranscript = (path: string): boolean => path.toLowerCase().endsWith(".jsonl");

/**
 * A session directory as the OS can use it. Claude Code on Windows sometimes
 * records Git Bash paths (`/c/Users/...`); Node and git need `C:\Users\...`.
 */
export function osDir(dir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return dir;
  const m = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(dir);
  if (!m) return dir;
  const drive = (m[1] ?? "").toUpperCase();
  const rest = (m[2] ?? "").replace(/\//g, "\\");
  return `${drive}:\\${rest}`;
}
