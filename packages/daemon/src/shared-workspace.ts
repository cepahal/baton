import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function sharedWorkspaceId(root: string, configured?: string): string {
  if (configured?.trim()) return configured.trim();
  return createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 32);
}

/** Resolves a workspace-relative file and rejects traversal and escaping symlinks. */
export function resolveSharedPath(root: string, relativePath: string): string {
  if (!isAbsolute(root) || !relativePath || relativePath.includes("\0")) {
    throw new Error("Choose an absolute shared workspace and a nonempty relative path.");
  }
  if (isAbsolute(relativePath))
    throw new Error("Remote paths must be relative to the shared workspace.");
  const realRoot = realpathSync(root);
  const candidate = resolve(realRoot, relativePath);
  if (!within(realRoot, candidate))
    throw new Error("The requested path escapes the shared workspace.");
  let existing = candidate;
  while (existing !== realRoot) {
    try {
      const realExisting = realpathSync(existing);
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
}

/** Confirms that the configured root is mounted, writable, and supports atomic rename. */
export function verifySharedWorkspace(root: string): { root: string; checkedAt: string } {
  if (!isAbsolute(root)) throw new Error("The shared workspace root must be an absolute path.");
  const canonical = realpathSync(root);
  if (!statSync(canonical).isDirectory())
    throw new Error("The shared workspace is not a directory.");
  const id = randomUUID();
  const temporary = resolve(canonical, `.baton-share-check-${id}.tmp`);
  const renamed = resolve(canonical, `.baton-share-check-${id}.ok`);
  const contents = `baton-shared-workspace:${id}`;
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, renamed);
    if (readFileSync(renamed, "utf8") !== contents) {
      throw new Error("The shared workspace read-back did not match.");
    }
  } catch (error) {
    throw new Error(`The shared workspace read/write/rename check failed: ${String(error)}`);
  } finally {
    rmSync(temporary, { force: true });
    rmSync(renamed, { force: true });
  }
  return { root: canonical, checkedAt: new Date().toISOString() };
}
