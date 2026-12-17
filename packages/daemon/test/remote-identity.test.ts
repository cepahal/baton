import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadMachineIdentity,
  signRemoteMessage,
  verifyRemoteMessage,
} from "../src/remote-identity.js";

describe("remote machine identity", () => {
  it("persists a keypair and signs machine messages without sending private keys", () => {
    const file = join(mkdtempSync(join(tmpdir(), "baton-identity-")), "identity.json");
    const identity = loadMachineIdentity(file, { name: "desk-a", os: "test", arch: "test" });
    const reloaded = loadMachineIdentity(file, {
      name: "desk-a-renamed",
      os: "test",
      arch: "test",
    });
    const message = signRemoteMessage(identity, { action: "pair_request", requestId: "r1" }, 1000);
    const verified = verifyRemoteMessage<typeof message.payload>(message, { now: 1000 });

    expect(reloaded.machineId).toBe(identity.machineId);
    expect(reloaded.fingerprint).toBe(identity.fingerprint);
    expect(reloaded.name).toBe("desk-a-renamed");
    expect(message.sender).not.toHaveProperty("privateKey");
    expect(verified.sender.machineId).toBe(identity.machineId);
    expect(verified.payload).toEqual({ action: "pair_request", requestId: "r1" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toHaveProperty("privateKey");
  });

  it("rejects tampered, replay-expired, and unexpected peer signatures", () => {
    const first = loadMachineIdentity(
      join(mkdtempSync(join(tmpdir(), "baton-identity-a-")), "key.json"),
    );
    const second = loadMachineIdentity(
      join(mkdtempSync(join(tmpdir(), "baton-identity-b-")), "key.json"),
    );
    const message = signRemoteMessage(first, { action: "run", task: "t1" }, 1000);
    expect(() =>
      verifyRemoteMessage({ ...message, payload: { action: "run", task: "other" } }, { now: 1000 }),
    ).toThrow("signature is invalid");
    expect(() => verifyRemoteMessage(message, { now: 200_001 })).toThrow("expired");
    expect(() => verifyRemoteMessage(message, { now: 1000, expectedPeer: second })).toThrow(
      "different machine identity",
    );
  });
});
