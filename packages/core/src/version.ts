/**
 * This build of Baton. Shown by `baton --version`, sent to the team server, and bundled in issue
 * reports. Keep it equal to `docs/version.md` (a test checks); a running daemon compares the two
 * and warns the model it launches when they differ.
 */
export const BATON_VERSION = "1.0.0";

/**
 * Version of the daemon ↔ team server protocol (`/ingest`). Bump it whenever a
 * change means an older daemon or server can't talk to a newer one; both sides
 * refuse a mismatch with a "please update" error instead of failing quietly.
 */
export const INGEST_PROTOCOL_VERSION = 3;

/** The first `x.y.z` line of a `docs/version.md`, or undefined. */
export function parseVersionFile(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^\d+\.\d+\.\d+$/.test(line));
}

/**
 * What to tell the model when the running build and the checkout disagree. `source` is the
 * file's contents, or an Error when it could not be read.
 */
export function versionWarning(
  running: string,
  file: string,
  source: string | Error,
): string | undefined {
  if (source instanceof Error) {
    return `BATON VERSION CHECK FAILED: cannot read ${file}: ${source.message}.`;
  }
  const version = parseVersionFile(source);
  if (version === undefined) {
    return `BATON VERSION CHECK FAILED: ${file} has no x.y.z version line. Fix the file.`;
  }
  if (version === running) return undefined;
  return `BATON VERSION MISMATCH: this Baton is running version ${running}, but ${file} says ${version}. Results may come from outdated code. Tell the user, and rebuild Baton (pnpm build, or scripts/update-local.ps1 for the desktop app).`;
}
