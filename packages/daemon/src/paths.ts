import { statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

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

export function pathsFoldCase(
  platform: NodeJS.Platform,
  anchor: string,
  probe: (dir: string) => boolean = volumeIgnoresCase,
): boolean {
  return platform === "win32" || (platform === "darwin" && probe(anchor));
}

export function fileKey(
  path: string,
  platform: NodeJS.Platform = process.platform,
  probe?: (dir: string) => boolean,
): string {
  const abs = resolve(path);
  return pathsFoldCase(platform, dirname(abs), probe) ? abs.toLowerCase() : abs;
}

export const isTranscript = (path: string): boolean => path.toLowerCase().endsWith(".jsonl");

export function osDir(dir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return dir;
  const m = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(dir);
  if (!m) return dir;
  const drive = (m[1] ?? "").toUpperCase();
  const rest = (m[2] ?? "").replace(/\//g, "\\");
  return `${drive}:\\${rest}`;
}
