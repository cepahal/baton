import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** Network shares can hang forever; give up after this long. */
export const WORKSPACE_PROBE_TIMEOUT_MS = 5000;

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Rejects if `work` takes longer than `timeoutMs`; the filesystem call is abandoned, not the event loop. */
export function withTimeout<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${timeoutMs} ms; is the share mounted?`)),
      timeoutMs,
    );
    timer.unref();
  });
  work.catch(() => {});
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Async twin of `resolveSharedPath`: rejects traversal and escaping symlinks without blocking. */
export async function resolveSharedPathAsync(
  root: string,
  relativePath: string,
  timeoutMs = WORKSPACE_PROBE_TIMEOUT_MS,
): Promise<string> {
  if (!isAbsolute(root) || !relativePath || relativePath.includes("\0")) {
    throw new Error("Choose an absolute shared workspace and a nonempty relative path.");
  }
  if (isAbsolute(relativePath))
    throw new Error("Remote paths must be relative to the shared workspace.");
  return withTimeout(
    (async () => {
      const realRoot = await realpath(root);
      const candidate = resolve(realRoot, relativePath);
      if (!within(realRoot, candidate))
        throw new Error("The requested path escapes the shared workspace.");
      let existing = candidate;
      while (existing !== realRoot) {
        try {
          const realExisting = await realpath(existing);
          if (!within(realRoot, realExisting))
            throw new Error("A workspace symlink escapes the shared workspace.");
          break;
        } catch (error) {
          if (error instanceof Error && error.message.includes("symlink escapes")) throw error;
          const parent = dirname(existing);
          if (parent === existing || !within(realRoot, parent)) break;
          existing = parent;
        }
      }
      return candidate;
    })(),
    timeoutMs,
    "Resolving the shared workspace path",
  );
}

/** Async twin of `verifySharedWorkspace`: mounted, writable, atomic rename, bounded by a timeout. */
export async function verifySharedWorkspaceAsync(
  root: string,
  timeoutMs = WORKSPACE_PROBE_TIMEOUT_MS,
): Promise<{ root: string; checkedAt: string }> {
  if (!isAbsolute(root)) throw new Error("The shared workspace root must be an absolute path.");
  return withTimeout(
    (async () => {
      const canonical = await realpath(root);
      if (!(await stat(canonical)).isDirectory())
        throw new Error("The shared workspace is not a directory.");
      const id = randomUUID();
      const temporary = resolve(canonical, `.baton-share-check-${id}.tmp`);
      const renamed = resolve(canonical, `.baton-share-check-${id}.ok`);
      const contents = `baton-shared-workspace:${id}`;
      try {
        await writeFile(temporary, contents, { flag: "wx", mode: 0o600, flush: true });
        await rename(temporary, renamed);
        if ((await readFile(renamed, "utf8")) !== contents)
          throw new Error("The shared workspace read-back did not match.");
      } catch (error) {
        throw new Error(`The shared workspace read/write/rename check failed: ${String(error)}`);
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
        await rm(renamed, { force: true }).catch(() => {});
      }
      return { root: canonical, checkedAt: new Date().toISOString() };
    })(),
    timeoutMs,
    "The shared workspace check",
  );
}

/** Async twin of `sharedWorkspaceId`: a configured ID wins, otherwise a hash of the real root path. */
export async function sharedWorkspaceIdAsync(
  root: string,
  configured?: string,
  timeoutMs = WORKSPACE_PROBE_TIMEOUT_MS,
): Promise<string> {
  if (configured?.trim()) return configured.trim();
  const real = await withTimeout(realpath(root), timeoutMs, "Reading the shared workspace root");
  return createHash("sha256").update(real).digest("hex").slice(0, 32);
}
