import { execFile } from "node:child_process";

export type ExecFile = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean; windowsVerbatimArguments?: boolean },
  callback: (error: Error | null) => void,
) => unknown;

const cmdEscape = (value: string): string => value.replace(/[\^&|<>()%!"]/g, "^$&");

export function openCommand(
  url: string,
  platform: NodeJS.Platform,
): { file: string; args: string[]; verbatim?: boolean } {
  if (platform === "darwin") return { file: "open", args: [url] };
  if (platform === "win32") {
    return {
      file: "cmd.exe",
      args: ["/d", "/s", "/c", `start "" ${cmdEscape(url)}`],
      verbatim: true,
    };
  }
  return { file: "xdg-open", args: [url] };
}

export function openUrl(
  url: string,
  options: { platform?: NodeJS.Platform; execFile?: ExecFile } = {},
): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return Promise.resolve(false);
  const cmd = openCommand(url, options.platform ?? process.platform);
  const run: ExecFile = options.execFile ?? execFile;
  return new Promise((resolve) => {
    try {
      run(
        cmd.file,
        cmd.args,
        {
          timeout: 15_000,
          windowsHide: true,
          ...(cmd.verbatim ? { windowsVerbatimArguments: true } : {}),
        },
        (error) => resolve(error === null),
      );
    } catch {
      resolve(false);
    }
  });
}
