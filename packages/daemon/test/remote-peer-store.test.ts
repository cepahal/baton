import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadMachineIdentity, signRemoteMessage } from "../src/remote-identity.js";
import { RemotePeerStore } from "../src/remote-peer-store.js";

const identity = (name: string) =>
  loadMachineIdentity(join(mkdtempSync(join(tmpdir(), "baton-pair-")), "identity.json"), {
    name,
    os: "test",
    arch: "test",
  });

describe("mutual machine pairing", () => {
  it("requires local acceptance on both machines before persisting trust", () => {
    const alice = identity("desk-a");
    const bob = identity("desk-b");
    const a = new RemotePeerStore();
    const b = new RemotePeerStore();
    const now = 1_000;
    const request = a.begin(
      { tailnetId: "tailscale-b", address: "100.64.0.2", name: "desk-b", os: "linux" },
      alice,
      now,
    );
    b.receiveRequest(request.request, "100.64.0.1", bob, now + 1);
    const acceptedByBob = b.acceptIncoming(request.id, bob, now + 2);
    a.acceptOnInitiator(acceptedByBob, "100.64.0.2", alice, now + 3);

    expect(a.snapshot(now + 3).peers).toHaveLength(0);
    expect(b.snapshot(now + 3).peers).toHaveLength(0);
    const commit = a.acceptOutgoing(request.id, alice, now + 4);
    const complete = b.commitIncoming(commit, "100.64.0.1", bob, now + 5);
    a.completeOutgoing(complete, "100.64.0.2", now + 6);

    expect(a.snapshot(now + 6).peers[0]?.identity.fingerprint).toBe(bob.fingerprint);
    expect(b.snapshot(now + 6).peers[0]?.identity.fingerprint).toBe(alice.fingerprint);
    expect(a.snapshot(now + 6).audit.map((event) => event.event)).toContain("paired");
  });

  it("rejects replayed, mismatched, and unaccepted commits", () => {
    const alice = identity("desk-a");
    const bob = identity("desk-b");
    const a = new RemotePeerStore();
    const b = new RemotePeerStore();
    const request = a.begin(
      { tailnetId: "tailscale-b", address: "100.64.0.2", name: "desk-b", os: "linux" },
      alice,
      1000,
    );
    b.receiveRequest(request.request, "100.64.0.1", bob, 1001);
    const forgedCommit = signRemoteMessage(
      alice,
      {
        type: "pair_commit",
        requestId: request.id,
        challenge: "wrong-challenge",
      },
      1002,
    );
    expect(() => b.commitIncoming(forgedCommit, "100.64.0.1", bob, 1002)).toThrow(
      "both local approvals",
    );
    expect(b.snapshot(1002).peers).toHaveLength(0);

    const acceptance = b.acceptIncoming(request.id, bob, 1003);
    a.acceptOnInitiator(acceptance, "100.64.0.2", alice, 1004);
    expect(() => a.acceptOnInitiator(acceptance, "100.64.0.2", alice, 1005)).toThrow(
      "already used",
    );
    expect(() => a.acceptOutgoing(request.id, alice, 1006)).not.toThrow();
  });

  it("expires an unaccepted challenge without creating a trusted peer", () => {
    const alice = identity("desk-a");
    const store = new RemotePeerStore();
    const request = store.begin(
      { tailnetId: "tailscale-b", address: "100.64.0.2", name: "desk-b", os: "linux" },
      alice,
      1000,
    );
    expect(() => store.acceptOutgoing(request.id, alice, 1000 + 10 * 60_000)).toThrow("expired");
    expect(store.snapshot(1000 + 10 * 60_000).peers).toHaveLength(0);
  });

  it("authenticates paired requests against the key, tailnet address, and a one-use nonce", () => {
    const alice = identity("desk-a");
    const bob = identity("desk-b");
    const a = new RemotePeerStore();
    const b = new RemotePeerStore();
    const request = a.begin(
      { tailnetId: "tailscale-b", address: "100.64.0.2", name: "desk-b", os: "linux" },
      alice,
      1000,
    );
    b.receiveRequest(request.request, "100.64.0.1", bob, 1001);
    const accept = b.acceptIncoming(request.id, bob, 1002);
    a.acceptOnInitiator(accept, "100.64.0.2", alice, 1003);
    const commit = a.acceptOutgoing(request.id, alice, 1004);
    const complete = b.commitIncoming(commit, "100.64.0.1", bob, 1005);
    a.completeOutgoing(complete, "100.64.0.2", 1006);

    const call = signRemoteMessage(alice, { type: "capabilities" }, 1007);
    expect(b.authenticate(call, "100.64.0.1", 1007).sender.machineId).toBe(alice.machineId);
    expect(() => b.authenticate(call, "100.64.0.1", 1007)).toThrow("already used");
    expect(() =>
      b.authenticate(signRemoteMessage(alice, { type: "capabilities" }, 1008), "100.64.0.9", 1008),
    ).toThrow("not paired");
  });
});
