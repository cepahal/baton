import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * The agentlink service registry Baton shares with Santaro and Keegan: each
 * tool writes `<home>/.agentlink/services/<name>.json` and reads the others'.
 * A missing or unreadable entry only means that link is off. See
 * docs/agentlink.md.
 */

export const AGENTLINK_VERSION = 1;

const Command = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
export type AgentCommand = z.infer<typeof Command>;

const DesktopLauncher = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
});
export type DesktopLauncher = z.infer<typeof DesktopLauncher>;

const Service = z.object({
  version: z.literal(AGENTLINK_VERSION),
  name: z.string().min(1),
  pid: z.number().int().nullish(),
  mcp: Command.nullish(),
  http: z.object({ url: z.string().url(), token: z.string().nullish() }).nullish(),
  launch: Command.nullish(),
  desktop: DesktopLauncher.nullish(),
  info: z.record(z.string(), z.unknown()).default({}),
});
export type AgentService = z.infer<typeof Service>;

/** `$AGENTLINK_HOME`, else `~/.agentlink`. */
export function agentlinkHome(): string {
  const override = z.string().min(1).safeParse(process.env.AGENTLINK_HOME);
  return override.success ? override.data : join(homedir(), ".agentlink");
}

const file = (home: string, name: string) => join(home, "services", `${name}.json`);

export function readService(name: string, home = agentlinkHome()): AgentService | undefined {
  try {
    const parsed = Service.safeParse(JSON.parse(readFileSync(file(home, name), "utf8")));
    return parsed.success && parsed.data.name === name ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function writeService(
  service: Omit<z.input<typeof Service>, "version">,
  home = agentlinkHome(),
): void {
  const path = file(home, service.name);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ version: AGENTLINK_VERSION, ...service }, null, 2), {
    mode: 0o600,
  });
  renameSync(temporary, path);
}

/** A loopback endpoint and its bearer token, when the entry has a live one. */
export function loopbackEndpoint(
  service: AgentService | undefined,
): { url: string; token: string } | undefined {
  const http = service?.http;
  if (!http) return undefined;
  const url = new URL(http.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return undefined;
  return { url: url.origin, token: http.token ?? "" };
}
