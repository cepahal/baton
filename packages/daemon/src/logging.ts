import { mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Level, type LevelWithSilent, type Logger, multistream, pino } from "pino";

const ROTATE_BYTES = 5 * 1024 * 1024;

const REDACT = [
  "token",
  "*.token",
  "*.*.token",
  "authorization",
  "*.authorization",
  "headers.authorization",
  "*.headers.authorization",
  "headers.cookie",
  "*.headers.cookie",
];

export const logFilePath = (stateDir: string, kind: "daemon" | "server"): string =>
  join(stateDir, "logs", `${kind}.log`);

export function createLogger(level: LevelWithSilent, file?: string): Logger {
  const options = { level, redact: { paths: REDACT, censor: "[redacted]" } };
  if (file === undefined || level === "silent") return pino(options);
  const streamLevel: Level = level;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size > ROTATE_BYTES) {
      renameSync(file, `${file}.1`);
    }
  } catch {
    return pino(options);
  }
  return pino(
    options,
    multistream([
      { level: streamLevel, stream: process.stdout },
      { level: streamLevel, stream: pino.destination({ dest: file, mkdir: true, sync: true }) },
    ]),
  );
}
