import { spawnSync } from "node:child_process";
import { isIP } from "node:net";
import { z } from "zod";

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

/** Runs only the local Tailscale status command; it never changes Tailscale configuration. */
export function readTailscaleStatus(env: NodeJS.ProcessEnv = process.env): TailnetStatus {
  const command = env.BATON_TAILSCALE_BINARY ?? "tailscale";
  const result = spawnSync(command, ["status", "--json"], {
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
    env,
  });
  if (result.error || result.status !== 0) {
    return {
      running: false,
      peers: [],
      error: "Tailscale is not installed or its backend is unavailable.",
    };
  }
  try {
    return parseTailscaleStatus(JSON.parse(result.stdout ?? ""));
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
  const octets = mapped.split(".").map(Number);
  if (
    octets.length === 4 &&
    octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  ) {
    return octets[0] === 100 && octets[1] !== undefined && octets[1] >= 64 && octets[1] <= 127;
  }
  return isIP(normalized) === 6 && normalized.startsWith("fd7a:115c:a1e0:");
}
