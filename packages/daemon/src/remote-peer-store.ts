import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  type MachineIdentity,
  type PublicMachineIdentity,
  signRemoteMessage,
  verifyRemoteMessage,
} from "./remote-identity.js";

export const PAIR_REQUEST_TTL_MS = 10 * 60_000;
const Target = z.object({
  tailnetId: z.string().min(1).max(256),
  address: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  os: z.string().min(1).max(64),
});
const Peer = z.object({
  identity: z.object({
    machineId: z.string(),
    name: z.string(),
    os: z.string(),
    arch: z.string(),
    fingerprint: z.string(),
    publicKey: z.string(),
  }),
  address: z.string(),
  pairedAt: z.string(),
  lastSeen: z.string().optional(),
});
const Pending = z.object({
  id: z.uuid(),
  challenge: z.string(),
  direction: z.enum(["incoming", "outgoing"]),
  target: Target,
  peer: Peer.shape.identity.nullable(),
  expiresAt: z.number().int().nonnegative(),
  acceptedHere: z.boolean(),
  acceptedThere: z.boolean(),
});
const AuditEvent = z.object({
  at: z.number().int().nonnegative(),
  requestId: z.uuid(),
  event: z.enum(["requested", "displayed", "accepted", "denied", "expired", "paired", "revoked"]),
  detail: z.string().optional(),
});
const SavedState = z.object({
  version: z.literal(1),
  peers: z.array(Peer).max(256),
  pending: z.array(Pending).max(256),
  seenNonces: z.array(z.string()).max(1024),
  audit: z.array(AuditEvent).max(2048),
});
type SavedState = z.infer<typeof SavedState>;
type PairPayload =
  | { type: "pair_request"; requestId: string; challenge: string; expiresAt: number }
  | { type: "pair_accept"; requestId: string; challenge: string }
  | { type: "pair_commit"; requestId: string; challenge: string }
  | { type: "pair_complete"; requestId: string; challenge: string }
  | { type: "pair_reject"; requestId: string; challenge: string }
  | { type: "pair_revoke"; machineId: string };

function challenge() {
  return randomBytes(32).toString("base64url");
}

/** Persisted mutual machine approvals; a remote acceptance alone never creates a peer. */
export class RemotePeerStore {
  #state: SavedState = { version: 1, peers: [], pending: [], seenNonces: [], audit: [] };

  constructor(readonly file?: string) {
    if (!file) return;
    try {
      this.#state = SavedState.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(
          `The saved remote peer file is invalid; refusing to trust peers: ${String(error)}`,
        );
      }
    }
  }

  snapshot(now = Date.now()) {
    this.#expire(now);
    return {
      peers: this.#state.peers,
      pending: this.#state.pending.map((item) => ({
        ...item,
        status: item.acceptedHere
          ? "waiting_for_peer_acceptance"
          : item.acceptedThere
            ? "waiting_for_local_acceptance"
            : "waiting_for_local_acceptance",
      })),
      audit: this.#state.audit.slice(-100),
    };
  }

  begin(targetInput: unknown, identity: MachineIdentity, now = Date.now()) {
    this.#expire(now);
    const target = Target.parse(targetInput);
    if (this.#state.peers.some((peer) => peer.address === target.address)) {
      throw new Error("This machine is already paired.");
    }
    const id = randomUUID();
    const secret = challenge();
    const expiresAt = now + PAIR_REQUEST_TTL_MS;
    this.#state.pending.push({
      id,
      challenge: secret,
      direction: "outgoing",
      target,
      peer: null,
      expiresAt,
      acceptedHere: false,
      acceptedThere: false,
    });
    this.#event(id, "requested", now, target.name);
    this.#save();
    return {
      request: signRemoteMessage(
        identity,
        { type: "pair_request", requestId: id, challenge: secret, expiresAt },
        now,
      ),
      id,
    };
  }

  receiveRequest(
    input: unknown,
    sourceAddress: string,
    _identity: MachineIdentity,
    now = Date.now(),
  ) {
    const verified = verifyRemoteMessage<PairPayload>(input, {
      now,
      maxAgeMs: PAIR_REQUEST_TTL_MS,
    });
    const payload = verified.payload;
    if (
      payload.type !== "pair_request" ||
      payload.expiresAt <= now ||
      payload.expiresAt > now + PAIR_REQUEST_TTL_MS
    ) {
      throw new Error("The pairing challenge is invalid or expired.");
    }
    this.#rememberNonce(verified.nonce);
    if (
      this.#state.peers.some((peer) => peer.identity.fingerprint === verified.sender.fingerprint)
    ) {
      throw new Error("This machine is already paired.");
    }
    if (this.#state.pending.some((item) => item.id === payload.requestId)) {
      throw new Error("This pairing request was already received.");
    }
    const target = Target.parse({
      tailnetId: verified.sender.machineId,
      address: sourceAddress,
      name: verified.sender.name,
      os: verified.sender.os,
    });
    this.#state.pending.push({
      id: z.uuid().parse(payload.requestId),
      challenge: payload.challenge,
      direction: "incoming",
      target,
      peer: verified.sender,
      expiresAt: payload.expiresAt,
      acceptedHere: false,
      acceptedThere: false,
    });
    this.#event(payload.requestId, "displayed", now, verified.sender.name);
    this.#save();
    return { requestId: payload.requestId };
  }

  acceptIncoming(id: string, identity: MachineIdentity, now = Date.now()) {
    const pending = this.#pending(id, "incoming", now);
    if (!pending.peer) throw new Error("The request has no verified public identity.");
    pending.acceptedHere = true;
    this.#event(id, "accepted", now, "accepted on the target machine");
    this.#save();
    return signRemoteMessage(
      identity,
      { type: "pair_accept", requestId: id, challenge: pending.challenge },
      now,
    );
  }

  acceptOnInitiator(
    input: unknown,
    sourceAddress: string,
    _identity: MachineIdentity,
    now = Date.now(),
  ) {
    const verified = verifyRemoteMessage<PairPayload>(input, {
      now,
      maxAgeMs: PAIR_REQUEST_TTL_MS,
    });
    const payload = verified.payload;
    if (payload.type !== "pair_accept") throw new Error("Expected a pairing acceptance.");
    this.#rememberNonce(verified.nonce);
    const pending = this.#pending(payload.requestId, "outgoing", now);
    if (pending.target.address !== sourceAddress || pending.challenge !== payload.challenge) {
      throw new Error("The acceptance does not match this machine's pairing challenge.");
    }
    pending.peer = verified.sender;
    pending.acceptedThere = true;
    this.#event(pending.id, "accepted", now, "accepted on the target machine");
    this.#save();
    return { requestId: pending.id };
  }

  acceptOutgoing(id: string, identity: MachineIdentity, now = Date.now()) {
    const pending = this.#pending(id, "outgoing", now);
    if (!pending.acceptedThere || !pending.peer) {
      throw new Error("The other machine has not accepted this request locally.");
    }
    pending.acceptedHere = true;
    this.#event(id, "accepted", now, "accepted on the initiating machine");
    this.#save();
    return signRemoteMessage(
      identity,
      { type: "pair_commit", requestId: id, challenge: pending.challenge },
      now,
    );
  }

  commitIncoming(
    input: unknown,
    sourceAddress: string,
    identity: MachineIdentity,
    now = Date.now(),
  ) {
    const verified = verifyRemoteMessage<PairPayload>(input, {
      now,
      maxAgeMs: PAIR_REQUEST_TTL_MS,
    });
    const payload = verified.payload;
    if (payload.type !== "pair_commit") throw new Error("Expected a pairing commit.");
    this.#rememberNonce(verified.nonce);
    const pending = this.#pending(payload.requestId, "incoming", now);
    if (
      !pending.acceptedHere ||
      pending.target.address !== sourceAddress ||
      pending.challenge !== payload.challenge ||
      pending.peer?.fingerprint !== verified.sender.fingerprint
    ) {
      throw new Error("The commit does not match both local approvals.");
    }
    this.#addPeer(pending, now);
    this.#event(pending.id, "paired", now);
    this.#save();
    return signRemoteMessage(
      identity,
      { type: "pair_complete", requestId: pending.id, challenge: pending.challenge },
      now,
    );
  }

  completeOutgoing(input: unknown, sourceAddress: string, now = Date.now()) {
    const verified = verifyRemoteMessage<PairPayload>(input, {
      now,
      maxAgeMs: PAIR_REQUEST_TTL_MS,
    });
    const payload = verified.payload;
    if (payload.type !== "pair_complete") throw new Error("Expected pairing completion.");
    this.#rememberNonce(verified.nonce);
    const pending = this.#pending(payload.requestId, "outgoing", now);
    if (
      !pending.acceptedHere ||
      !pending.acceptedThere ||
      pending.target.address !== sourceAddress ||
      pending.challenge !== payload.challenge ||
      pending.peer?.fingerprint !== verified.sender.fingerprint
    ) {
      throw new Error("The completion does not match both local approvals.");
    }
    this.#addPeer(pending, now);
    this.#event(pending.id, "paired", now);
    this.#save();
    return this.#state.peers.find(
      (peer) => peer.identity.fingerprint === verified.sender.fingerprint,
    );
  }

  reject(id: string, now = Date.now()) {
    const pending = this.#state.pending.find((item) => item.id === id);
    if (!pending) return;
    this.#state.pending = this.#state.pending.filter((item) => item.id !== id);
    this.#event(id, "denied", now);
    this.#save();
  }

  rejectionMessage(id: string, identity: MachineIdentity, now = Date.now()) {
    const pending = this.#state.pending.find((item) => item.id === id);
    if (!pending) throw new Error("The pairing request is missing or already handled.");
    return signRemoteMessage(
      identity,
      { type: "pair_reject", requestId: pending.id, challenge: pending.challenge },
      now,
    );
  }

  receiveRejection(input: unknown, sourceAddress: string, now = Date.now()) {
    const verified = verifyRemoteMessage<PairPayload>(input, {
      now,
      maxAgeMs: PAIR_REQUEST_TTL_MS,
    });
    const payload = verified.payload;
    if (payload.type !== "pair_reject") throw new Error("Expected a pairing rejection.");
    this.#rememberNonce(verified.nonce);
    const pending = this.#state.pending.find((item) => item.id === payload.requestId);
    if (
      !pending ||
      pending.target.address !== sourceAddress ||
      pending.challenge !== payload.challenge
    ) {
      throw new Error("The rejection does not match an active pairing request.");
    }
    if (pending.peer && pending.peer.fingerprint !== verified.sender.fingerprint) {
      throw new Error("The rejection came from a different machine identity.");
    }
    this.#state.pending = this.#state.pending.filter((item) => item.id !== pending.id);
    this.#event(pending.id, "denied", now, "the other machine declined pairing");
    this.#save();
    return { requestId: pending.id };
  }

  revoke(machineId: string) {
    const peer = this.#state.peers.find((item) => item.identity.machineId === machineId);
    if (!peer) return;
    this.#state.peers = this.#state.peers.filter((peer) => peer.identity.machineId !== machineId);
    this.#event(randomUUID(), "revoked", Date.now(), peer.identity.name);
    this.#save();
  }

  find(machineId: string) {
    return this.#state.peers.find((peer) => peer.identity.machineId === machineId);
  }

  /** Authenticates ordinary requests against both the saved key and Tailscale source address. */
  authenticate(input: unknown, sourceAddress: string, now = Date.now()) {
    const peer = this.#state.peers.find((item) => item.address === sourceAddress);
    if (!peer) throw new Error("This Tailscale machine is not paired with Baton.");
    const verified = verifyRemoteMessage(input, { now, expectedPeer: peer.identity });
    this.#rememberNonce(verified.nonce);
    return verified;
  }

  #pending(id: string, direction: "incoming" | "outgoing", now: number) {
    this.#expire(now);
    const pending = this.#state.pending.find(
      (item) => item.id === id && item.direction === direction,
    );
    if (!pending)
      throw new Error("The pairing request is missing, expired, or has already been handled.");
    return pending;
  }

  #rememberNonce(nonce: string) {
    if (this.#state.seenNonces.includes(nonce))
      throw new Error("This signed request was already used.");
    this.#state.seenNonces.push(nonce);
    this.#state.seenNonces = this.#state.seenNonces.slice(-1024);
  }

  #expire(now: number) {
    const expired = this.#state.pending.filter((item) => item.expiresAt <= now);
    if (!expired.length) return;
    this.#state.pending = this.#state.pending.filter((item) => item.expiresAt > now);
    for (const item of expired) this.#event(item.id, "expired", now);
    this.#save();
  }

  #addPeer(pending: z.infer<typeof Pending>, now: number) {
    if (!pending.peer) throw new Error("The paired identity is unavailable.");
    this.#state.peers = this.#state.peers.filter(
      (peer) => peer.identity.machineId !== pending.peer?.machineId,
    );
    this.#state.peers.push({
      identity: pending.peer as PublicMachineIdentity,
      address: pending.target.address,
      pairedAt: new Date(now).toISOString(),
    });
    this.#state.pending = this.#state.pending.filter((item) => item.id !== pending.id);
  }

  #event(id: string, event: z.infer<typeof AuditEvent>["event"], at: number, detail?: string) {
    this.#state.audit.push({
      at,
      requestId: z.uuid().parse(id),
      event,
      ...(detail ? { detail } : {}),
    });
    this.#state.audit = this.#state.audit.slice(-2048);
  }

  #save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.#state), { mode: 0o600, flush: true });
    renameSync(temporary, this.file);
  }
}
