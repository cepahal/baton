export const BATON_VERSION = "1.0.1";

export const INGEST_PROTOCOL_VERSION = 3;

export function parseVersionFile(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^\d+\.\d+\.\d+$/.test(line));
}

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
