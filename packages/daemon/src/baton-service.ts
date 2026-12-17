import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readService, writeService } from "./agentlink.js";

const here = dirname(fileURLToPath(import.meta.url));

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
  writeService(
    {
      name: "baton",
      pid: process.pid,
      http: { url },
      launch: { command: process.execPath, args: [entry, "start"], env: {} },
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
