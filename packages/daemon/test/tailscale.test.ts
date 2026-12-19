import { describe, expect, it } from "vitest";
import {
  isTailscaleAddress,
  parseTailscaleStatus,
  readTailscaleStatus,
  tailscaleBinary,
} from "../src/tailscale.js";

describe("Tailscale discovery", () => {
  it("lists only online peers with Tailscale addresses and identifies the local node", () => {
    const status = parseTailscaleStatus({
      BackendState: "Running",
      Self: { ID: "self-id", HostName: "desk-a", OS: "windows", TailscaleIPs: ["100.90.0.1"] },
      Peer: {
        "peer-key": {
          ID: "peer-id",
          HostName: "desk-b",
          DNSName: "desk-b.example.ts.net.",
          OS: "linux",
          Online: true,
          TailscaleIPs: ["100.90.0.2", "192.168.1.2"],
        },
        offline: { HostName: "desk-c", OS: "macos", Online: false, TailscaleIPs: ["100.90.0.3"] },
      },
    });
    expect(status).toMatchObject({ running: true, self: { name: "desk-a" } });
    expect(status.peers).toHaveLength(2);
    expect(status.peers[0]).toMatchObject({
      id: "peer-id",
      name: "desk-b",
      dnsName: "desk-b.example.ts.net",
      addresses: ["100.90.0.2"],
      online: true,
    });
  });

  it("accepts only Tailscale IPv4/IPv6 source ranges", () => {
    expect(isTailscaleAddress("100.64.0.1")).toBe(true);
    expect(isTailscaleAddress("100.127.255.254")).toBe(true);
    expect(isTailscaleAddress("::ffff:100.90.0.2")).toBe(true);
    expect(isTailscaleAddress("fd7a:115c:a1e0:ab12::1")).toBe(true);
    expect(isTailscaleAddress("fd7a:115c:a1e0:xyz")).toBe(false);
    expect(isTailscaleAddress("100.128.0.1")).toBe(false);
    expect(isTailscaleAddress("192.168.1.2")).toBe(false);
  });

  it("requires exactly four decimal octets", () => {
    for (const bad of [
      "100.64.0.",
      "100.64.0.0x1",
      "100.64.0",
      "100.64.0.1.2",
      "100.64..1",
      "100.64.0.-1",
      "100.64.0.256",
    ])
      expect(isTailscaleAddress(bad), bad).toBe(false);
  });
});

describe("Tailscale binary and async status", () => {
  it("prefers BATON_TAILSCALE_BINARY, then the macOS app, then Homebrew, then PATH", () => {
    const only =
      (...present: string[]) =>
      (path: string) =>
        present.includes(path);
    expect(tailscaleBinary({ BATON_TAILSCALE_BINARY: "/x/ts" }, "darwin", only())).toBe("/x/ts");
    const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    expect(tailscaleBinary({}, "darwin", only(app, "/opt/homebrew/bin/tailscale"))).toBe(app);
    expect(tailscaleBinary({}, "darwin", only("/opt/homebrew/bin/tailscale"))).toBe(
      "/opt/homebrew/bin/tailscale",
    );
    expect(tailscaleBinary({}, "darwin", only("/usr/local/bin/tailscale"))).toBe(
      "/usr/local/bin/tailscale",
    );
    expect(tailscaleBinary({}, "darwin", only())).toBe("tailscale");
    expect(tailscaleBinary({}, "linux", only(app))).toBe("tailscale");
  });

  it("reads status without blocking and reports a failing binary as not running", async () => {
    const ok = await readTailscaleStatus(
      {},
      {
        exec: async () => JSON.stringify({ BackendState: "Running", Peer: {} }),
        platform: "linux",
      },
    );
    expect(ok.running).toBe(true);
    const failed = await readTailscaleStatus(
      {},
      {
        exec: async () => {
          throw new Error("ENOENT");
        },
        platform: "linux",
      },
    );
    expect(failed).toMatchObject({ running: false, peers: [] });
  });
});
