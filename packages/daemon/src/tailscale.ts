import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";
import { type ExecText, execText } from "./exec-text.js";

const AddressList = z.array(z.string());
const NodeInfo = z.object({
  ID: z.string().optional(),
  HostName: z.string().optional(),
  DNSName: z.string().optional(),
  OS: z.string().optional(),
  Online: z.boolean().optional(),
  TailscaleIPs: AddressList.optional(),
});
const Status = z.object({
  BackendState: z.string(),
  Self: NodeInfo.optional(),
  Peer: z.record(z.string(), NodeInfo).default({}),
});

export type TailnetPeer = {
  id: string;
  name: string;
  dnsName?: string;
  os: string;
  online: boolean;
  addresses: string[];
};

export type TailnetStatus = {
  running: boolean;
  self?: TailnetPeer;
  peers: TailnetPeer[];
  error?: string;
};

function peer(id: string, value: z.infer<typeof NodeInfo>): TailnetPeer {
  const dnsName = value.DNSName?.replace(/\.$/, "");
  return {
    id: value.ID ?? id,
    name: value.HostName ?? dnsName ?? id,
    ...(dnsName ? { dnsName } : {}),
    os: value.OS ?? "unknown",
    online: value.Online ?? true,
    addresses: value.TailscaleIPs?.filter(isTailscaleAddress) ?? [],
  };
}

export function parseTailscaleStatus(input: unknown): TailnetStatus {
  const parsed = Status.safeParse(input);
  if (!parsed.success)
    return { running: false, peers: [], error: "Tailscale returned an invalid status." };
  const peers = Object.entries(parsed.data.Peer).map(([id, value]) => peer(id, value));
  return {
    running: parsed.data.BackendState === "Running",
    ...(parsed.data.Self ? { self: peer(parsed.data.Self.ID ?? "self", parsed.data.Self) } : {}),
    peers,
    ...(parsed.data.BackendState === "Running"
      ? {}
      : { error: `Tailscale is ${parsed.data.BackendState.toLowerCase()}.` }),
  };
}

const DARWIN_TAILSCALE_PATHS = [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
];

/** BATON_TAILSCALE_BINARY, then the usual macOS install locations, then PATH. */
export function tailscaleBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string {
  const configured = env.BATON_TAILSCALE_BINARY?.trim();
  if (configured) return configured;
  if (platform === "darwin") {
    const found = DARWIN_TAILSCALE_PATHS.find((path) => exists(path));
    if (found) return found;
  }
  return "tailscale";
}

/** Runs only the local Tailscale status command; it never changes Tailscale configuration. */
export async function readTailscaleStatus(
  env: NodeJS.ProcessEnv = process.env,
  deps: { exec?: ExecText; platform?: NodeJS.Platform; exists?: (path: string) => boolean } = {},
): Promise<TailnetStatus> {
  const command = tailscaleBinary(env, deps.platform, deps.exists);
  let stdout: string;
  try {
    stdout = await (deps.exec ?? execText)(command, ["status", "--json"], {
      timeoutMs: 3000,
      env,
    });
  } catch {
    return {
      running: false,
      peers: [],
      error: "Tailscale is not installed or its backend is unavailable.",
    };
  }
  try {
    return parseTailscaleStatus(JSON.parse(stdout));
  } catch {
    return { running: false, peers: [], error: "Tailscale returned invalid JSON." };
  }
}

/** Tailscale IPv4 (100.64.0.0/10) or IPv6 (fd7a:115c:a1e0::/48) address. */
export function isTailscaleAddress(address: string): boolean {
  const normalized =
    address
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  const mapped = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
  const parts = mapped.split(".");
  // Exactly four plain decimal octets: no empty, hex, signed or padded-with-junk parts.
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part))) {
    const octets = parts.map(Number);
    if (octets.some((part) => part > 255)) return false;
    return octets[0] === 100 && octets[1] !== undefined && octets[1] >= 64 && octets[1] <= 127;
  }
  return isIP(normalized) === 6 && normalized.startsWith("fd7a:115c:a1e0:");
}
