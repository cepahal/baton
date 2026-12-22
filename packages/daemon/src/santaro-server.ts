import { existsSync } from "node:fs";
import { type AgentCommand, agentlinkHome, readService } from "./agentlink.js";

export function santaroServer(
  env: NodeJS.ProcessEnv = process.env,
  home = agentlinkHome(),
): AgentCommand | undefined {
  if (env.SANTARO_BINARY) {
    if (!existsSync(env.SANTARO_BINARY)) return undefined;
    return {
      command: env.SANTARO_BINARY,
      args: [],
      env: env.SANTARO_CONFIG ? { SANTARO_CONFIG: env.SANTARO_CONFIG } : {},
    };
  }
  const registered = readService("santaro", home)?.mcp;
  return registered && existsSync(registered.command) ? registered : undefined;
}
