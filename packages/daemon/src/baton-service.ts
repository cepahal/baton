import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type DesktopLauncher, readService, writeService } from "./agentlink.js";

const here = dirname(fileURLToPath(import.meta.url));

/** Resolves the desktop app launcher (`BATON_DESKTOP_APP` or the packaged location). */
export function resolveDesktopLauncher(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  baseDir = here,
): DesktopLauncher | undefined {
  const fromEnv = env.BATON_DESKTOP_APP?.trim();
  const candidates: string[] = [];
  if (fromEnv) {
    candidates.push(resolve(fromEnv));
  } else if (platform === "darwin") {
    // Baton.app/Contents/Resources/packages/daemon/dist -> Baton.app/Contents/MacOS/Baton
    candidates.push(resolve(baseDir, "../../../../MacOS/Baton"));
  } else if (platform === "win32") {
    // Baton/packages/daemon/dist -> Baton/Baton.exe
    candidates.push(resolve(baseDir, "../../../Baton.exe"));
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (candidate.endsWith(".app")) {
      const binary = join(candidate, "Contents", "MacOS", "Baton");
      return existsSync(binary)
        ? { command: binary, args: [] }
        : { command: "open", args: ["-a", candidate, "--args"] };
    }
    return { command: candidate, args: [] };
  }
  return undefined;
}

/**
 * Registers this daemon in the agentlink registry, so Santaro can open the
 * Baton sidebar and start the daemon when it is not running. Returns a function
 * that clears the live parts (pid, endpoint) again on shutdown.
 */
export function registerBaton(
  url: string,
  home?: string,
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  const html = env.BATON_MCP_APP_HTML
    ? resolve(env.BATON_MCP_APP_HTML)
    : resolve(here, "../../../apps/web/dist-mcp/index.html");
  const entry = resolve(here, "index.js");
  const desktop = resolveDesktopLauncher(env);
  writeService(
    {
      name: "baton",
      pid: process.pid,
      http: { url },
      launch: { command: process.execPath, args: [entry, "start"], env: {} },
      ...(desktop ? { desktop } : {}),
      info: { ...(existsSync(html) ? { mcpAppHtml: html } : {}), viewer: `${url}/` },
    },
    home,
  );
  return () => {
    const current = readService("baton", home);
    if (current?.pid !== process.pid) return;
    writeService({ ...current, pid: null, http: null }, home);
  };
}
