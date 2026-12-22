import {
  type BatonEvent,
  fileTouches,
  type LineRange,
  mergeRanges,
  repoRelativePath,
  type TouchedFile,
} from "@baton/core";

export const MAX_FILES_PER_SESSION = 500;
const MAX_RANGES_PER_FILE = 64;

export class SessionFiles {
  readonly #bySession = new Map<string, Map<string, LineRange[]>>();

  record(event: BatonEvent): void {
    const touches = fileTouches(event);
    if (touches.length === 0) return;
    let files = this.#bySession.get(event.sessionId);
    if (!files) {
      files = new Map();
      this.#bySession.set(event.sessionId, files);
    }
    for (const t of touches) {
      const key = absolutePath(t.path, event.projectPath);
      const prev = files.get(key) ?? [];
      files.delete(key);
      let ranges = mergeRanges([...prev, ...t.ranges]);
      if (ranges.length > MAX_RANGES_PER_FILE) {
        const first = ranges[0];
        const last = ranges.at(-1);
        ranges = first && last ? [[first[0], last[1]]] : [];
      }
      files.set(key, ranges);
    }
    while (files.size > MAX_FILES_PER_SESSION) {
      const oldest = files.keys().next().value;
      if (oldest === undefined) break;
      files.delete(oldest);
    }
  }

  forget(sessionId: string): void {
    this.#bySession.delete(sessionId);
  }

  files(sessionId: string, root: string | null): TouchedFile[] {
    const files = this.#bySession.get(sessionId);
    if (!files) return [];
    return [...files].map(([path, ranges]) => ({
      path: (root === null ? null : repoRelativePath(root, path)) || path,
      ranges: ranges.map(([a, b]) => [a, b] as [number, number]),
    }));
  }
}

export function absolutePath(path: string, cwd: string): string {
  const isAbs = /^([a-z]:[\\/]|[\\/])/i.test(path);
  const joined = (isAbs || cwd === "" ? path : `${cwd.replace(/[\\/]+$/, "")}/${path}`).replace(
    /\\/g,
    "/",
  );
  const unc = /^\/\/[^/]/.test(joined);
  const parts: string[] = [];
  for (const seg of (unc ? joined.slice(2) : joined).split("/")) {
    if (seg === "." || (seg === "" && parts.length > 0)) continue;
    if (seg === ".." && parts.length > 1) parts.pop();
    else parts.push(seg);
  }
  return `${unc ? "//" : ""}${parts.join("/")}`;
}
