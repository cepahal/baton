import { describe, expect, it } from "vitest";
import { isTailscaleAddress, parseTailscaleStatus } from "../src/tailscale.js";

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
});
