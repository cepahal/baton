import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadMachineIdentity, signRemoteMessage } from "../src/remote-identity.js";
import {
  comparisonCode,
  MAX_PENDING_PER_DIRECTION,
  RemotePeerStore,
} from "../src/remote-peer-store.js";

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

describe("pairing safety and persistence", () => {
  const target = { tailnetId: "nPeer", address: "100.64.0.2", name: "desk-b", os: "linux" };

  it("shows the same six-digit comparison code on both machines", () => {
    const alice = identity("desk-a");
    const bob = identity("desk-b");
    const a = new RemotePeerStore();
    const b = new RemotePeerStore();
    const request = a.begin(target, alice, 1000);
    expect(a.snapshot(1000).pending[0]?.code).toBeNull();
    b.receiveRequest(request.request, "100.64.0.1", bob, 1001);
    const incoming = b.snapshot(1001).pending[0];
    expect(incoming?.code).toMatch(/^\d{3} \d{3}$/);
    expect(incoming?.peerFingerprint).toBe(alice.fingerprint);
    a.acceptOnInitiator(b.acceptIncoming(request.id, bob, 1002), "100.64.0.2", alice, 1003);
    expect(a.snapshot(1003).pending[0]?.code).toBe(incoming?.code);
    expect(comparisonCode(alice.publicKey, bob.publicKey, "c")).toBe(
      comparisonCode(bob.publicKey, alice.publicKey, "c"),
    );
    expect(comparisonCode(alice.publicKey, bob.publicKey, "c")).not.toBe(
      comparisonCode(alice.publicKey, bob.publicKey, "d"),
    );
  });

  it("turns a request from an already-paired machine into a re-pair that needs approval", () => {
    const alice = identity("desk-a");
    const bob = identity("desk-b");
    const a = new RemotePeerStore();
    const b = new RemotePeerStore();
    const first = a.begin(target, alice, 1000);
    b.receiveRequest(first.request, "100.64.0.1", bob, 1001);
    a.acceptOnInitiator(b.acceptIncoming(first.id, bob, 1002), "100.64.0.2", alice, 1003);
    const commit = a.acceptOutgoing(first.id, alice, 1004);
    const complete = b.commitIncoming(commit, "100.64.0.1", bob, 1005);
    a.completeOutgoing(complete, "100.64.0.2", 1006);

    // A revokes B while B is offline; B still believes it is paired.
    a.revoke(bob.machineId);
    const second = a.begin(target, alice, 2000);
    expect(() => b.receiveRequest(second.request, "100.64.0.1", bob, 2001)).not.toThrow();
    const pending = b.snapshot(2001).pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ repair: true, acceptedHere: false });
    expect(b.snapshot(2001).peers).toHaveLength(1);
  });

  it("caps waiting incoming requests", () => {
    const bob = identity("desk-b");
    const b = new RemotePeerStore();
    for (let i = 0; i < MAX_PENDING_PER_DIRECTION; i += 1) {
      const sender = identity(`sender-${i}`);
      const request = new RemotePeerStore().begin(target, sender, 1000);
      b.receiveRequest(request.request, `100.64.1.${i}`, bob, 1001);
    }
    const extra = new RemotePeerStore().begin(target, identity("one-more"), 1000);
    expect(() => b.receiveRequest(extra.request, "100.64.2.1", bob, 1001)).toThrow("Too many");
  });

  it("persists used nonces and queued revokes across a restart", async () => {
    const alice = identity("desk-a");
    const bob = identity("desk-b");
    const file = join(mkdtempSync(join(tmpdir(), "baton-peers-")), "remote-peers.json");
    const b = await RemotePeerStore.load(file);
    const request = new RemotePeerStore().begin(target, alice, 1000);
    b.receiveRequest(request.request, "100.64.0.1", bob, 1001);
    b.queueRevoke({ identity: alice, address: "100.64.0.1" }, 1002);
    await b.flush();
    const reloaded = await RemotePeerStore.load(file);
    expect(() => reloaded.receiveRequest(request.request, "100.64.0.1", bob, 1003)).toThrow(
      "already used",
    );
    expect(reloaded.revokeQueue(1003)).toHaveLength(1);
  });

  it("migrates the bare file and keeps every valid record when some are damaged", async () => {
    const alice = identity("desk-a");
    const dir = mkdtempSync(join(tmpdir(), "baton-peers-"));
    const file = join(dir, "remote-peers.json");
    const peer = {
      identity: { ...alice, privateKey: undefined },
      address: "100.64.0.1",
      pairedAt: new Date(0).toISOString(),
    };
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        peers: [peer, { broken: true }],
        pending: Array.from({ length: 300 }, () => ({ broken: true })),
        seenNonces: ["n1"],
        audit: [],
      }),
    );
    const store = await RemotePeerStore.load(file);
    expect(store.snapshot().peers).toHaveLength(1);
    expect(store.snapshot().pending).toHaveLength(0);
  });
});

describe("worker-side peers and unbound traffic", () => {
  const nodes = (address: string) => [{ id: "nAlice", addresses: [address] }];
  const pairWorker = (alice = identity("desk-a"), bob = identity("desk-b")) => {
    const a = new RemotePeerStore();
    const b = new RemotePeerStore();
    const request = a.begin(
      { tailnetId: "nBob", address: "100.64.0.2", name: "desk-b", os: "linux" },
      alice,
      1000,
    );
    b.receiveRequest(request.request, "100.64.0.1", bob, 1001);
    a.acceptOnInitiator(b.acceptIncoming(request.id, bob, 1002), "100.64.0.2", alice, 1003);
    const commit = a.acceptOutgoing(request.id, alice, 1004);
    b.commitIncoming(commit, "100.64.0.1", bob, 1005, nodes("100.64.0.1"));
    return { a, b, alice, bob };
  };

  it("stores the initiator's node id and follows it to a new address", () => {
    const { b, alice } = pairWorker();
    expect(b.find(alice.machineId)?.tailnetId).toBe("nAlice");
    const call = (at: number) => signRemoteMessage(alice, { type: "capabilities" }, at);
    // New address that Tailscale does not attribute to the node: refused, address unchanged.
    expect(() => b.authenticate(call(2000), "100.64.0.9", 2000, nodes("100.64.0.5"))).toThrow(
      "not paired",
    );
    expect(b.find(alice.machineId)?.address).toBe("100.64.0.1");
    // The node really moved there: accepted and followed.
    expect(
      b.authenticate(call(2001), "100.64.0.5", 2001, nodes("100.64.0.5")).sender.machineId,
    ).toBe(alice.machineId);
    expect(b.find(alice.machineId)?.address).toBe("100.64.0.5");
  });

  it("remembers no nonce for messages that match no pending request or peer", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "baton-flood-")), "peers.json");
    const store = new RemotePeerStore(file);
    const me = identity("worker");
    const stranger = identity("stranger");
    const id = "11111111-1111-4111-8111-111111111111";
    const body = (type: string) =>
      signRemoteMessage(stranger, { type, requestId: id, challenge: "x" }, 1000);
    for (let i = 0; i < 20; i++) {
      expect(() => store.acceptOnInitiator(body("pair_accept"), "100.64.0.9", me, 1000)).toThrow();
      expect(() => store.commitIncoming(body("pair_commit"), "100.64.0.9", me, 1000)).toThrow();
      expect(() => store.completeOutgoing(body("pair_complete"), "100.64.0.9", 1000)).toThrow();
      expect(() => store.receiveRejection(body("pair_reject"), "100.64.0.9", 1000)).toThrow();
      expect(() => store.authenticate(body("x"), "100.64.0.9", 1000)).toThrow();
    }
    await store.flush();
    // Nothing was worth saving; if a file exists it holds no nonces.
    const saved = existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as { seenNonces?: unknown[] })
      : {};
    expect(saved.seenNonces ?? []).toHaveLength(0);
  });

  it("keeps a paired peer's replay protection through a flood from strangers", () => {
    const { b, alice } = pairWorker();
    const call = signRemoteMessage(alice, { type: "capabilities" }, 3000);
    b.authenticate(call, "100.64.0.1", 3000);
    const stranger = identity("stranger");
    for (let i = 0; i < 3000; i++)
      expect(() =>
        b.authenticate(signRemoteMessage(stranger, { type: "x" }, 3000), "100.64.0.9", 3000),
      ).toThrow();
    expect(() => b.authenticate(call, "100.64.0.1", 3001)).toThrow("already used");
  });
});
