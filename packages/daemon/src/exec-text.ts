import { execFile } from "node:child_process";

/** Runs a program and resolves with its stdout; rejects on failure or timeout. Never blocks the event loop. */
export type ExecText = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<string>;

export const execText: ExecText = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
