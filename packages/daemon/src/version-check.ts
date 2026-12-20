import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BATON_VERSION, versionWarning } from "@baton/core";

/** The repository this daemon was built from, found by walking up to `pnpm-workspace.yaml`. */
export function checkoutRoot(
  start: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * A warning for the model when this build and the checkout's `docs/version.md` disagree. Re-read
 * on every call, so a `git pull` is noticed by a daemon that is already running. A packaged
 * desktop app has no checkout and is never warned.
 */
export function currentVersionWarning(
  root: string | undefined = checkoutRoot(),
  running: string = BATON_VERSION,
): string | undefined {
  if (root === undefined) return undefined;
  const file = join(root, "docs", "version.md");
  let source: string | Error;
  try {
    source = readFileSync(file, "utf8");
  } catch (err) {
    source = err instanceof Error ? err : new Error(String(err));
  }
  return versionWarning(running, file, source);
}
