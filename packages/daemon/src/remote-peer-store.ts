import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { z } from "zod";
import {
  type MachineIdentity,
  type PublicMachineIdentity,
  SIGNED_MESSAGE_FUTURE_SKEW_MS,
  SIGNED_MESSAGE_MAX_AGE_MS,
  signRemoteMessage,
  verifyRemoteMessage,
} from "./remote-identity.js";
import { isTailscaleAddress } from "./tailscale.js";
import {
  loadVersioned,
  parseRecords,
  saveVersioned,
  type VersionedSpec,
} from "./versioned-file.js";

export const PAIR_REQUEST_TTL_MS = 10 * 60_000;
/** Incoming (and outgoing) pairing requests that may be waiting at once. */
export const MAX_PENDING_PER_DIRECTION = 16;
/**
 * Nonces are remembered per sender and only until the message they came with would be refused
 * as too old anyway, so one sender's traffic can never push out another sender's entries.
 * The cap sits above what the per-address request limit allows within an ordinary message's lifetime.
 */
export const MAX_NONCES_PER_SENDER = 2048;
const ORDINARY_NONCE_TTL_MS = SIGNED_MESSAGE_MAX_AGE_MS + SIGNED_MESSAGE_FUTURE_SKEW_MS;
const PAIRING_NONCE_TTL_MS = PAIR_REQUEST_TTL_MS + SIGNED_MESSAGE_FUTURE_SKEW_MS;
const REVOKE_NOTICE_TTL_MS = 30 * 24 * 60 * 60_000;
const Target = z.object({
  tailnetId: z.string().min(1).max(256),
  address: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  os: z.string().min(1).max(64),
});
const Identity = z.object({
  machineId: z.string(),
  name: z.string(),
  os: z.string(),
  arch: z.string(),
  fingerprint: z.string(),
  publicKey: z.string(),
});
const Peer = z.object({
  identity: Identity,
  address: z.string(),
  /** The peer's Tailscale node ID, used to follow its address when it changes. */
  tailnetId: z.string().min(1).max(256).optional(),
  pairedAt: z.string(),
  lastSeen: z.string().optional(),
});
const Pending = z.object({
  id: z.uuid(),
  challenge: z.string(),
  direction: z.enum(["incoming", "outgoing"]),
  target: Target,
  peer: Identity.nullable(),
  expiresAt: z.number().int().nonnegative(),
  acceptedHere: z.boolean(),
  acceptedThere: z.boolean(),
  /** Six-digit code both screens must show; known once both public keys are. */
  code: z.string().optional(),
  /** The sender is already paired here (e.g. it revoked us while we were offline). */
  repair: z.boolean().optional(),
});
const AuditEvent = z.object({
  at: z.number().int().nonnegative(),
  requestId: z.uuid(),
  event: z.enum(["requested", "displayed", "accepted", "denied", "expired", "paired", "revoked"]),
  detail: z.string().optional(),
});
const SeenNonce = z.object({
  /** Fingerprint of the signing machine; empty for nonces saved before they were kept per sender. */
  sender: z.string(),
  nonce: z.string(),
  /** Until when a replay of this nonce could still be accepted. */
  until: z.number().int().nonnegative(),
});
const RevokeNotice = z.object({
  machineId: z.string(),
  address: z.string(),
  identity: Identity,
  queuedAt: z.number().int().nonnegative(),
});
type SavedState = {
  peers: z.infer<typeof Peer>[];
  pending: z.infer<typeof Pending>[];
  seenNonces: z.infer<typeof SeenNonce>[];
  audit: z.infer<typeof AuditEvent>[];
  revokeQueue: z.infer<typeof RevokeNotice>[];
};
export type PendingPairing = z.infer<typeof Pending>;
export type RevokeNotice = z.infer<typeof RevokeNotice>;

const emptyState = (): SavedState => ({
  peers: [],
  pending: [],
  seenNonces: [],
  audit: [],
  revokeQueue: [],
});

/**
 * The remote peers file. Version 0 was the bare `{ version: 1, peers, … }`
 * object; records are checked one by one so one bad entry never loses the rest.
 */
/** What the peer store needs to know about a Tailscale node to follow a paired machine to it. */
export type TailnetNodeRef = { id: string; addresses: readonly string[] };

// Version 2 keeps each used nonce with its sender and expiry; version 1 had bare strings.
export const REMOTE_PEERS_FILE: VersionedSpec<SavedState> = {
  what: "remote peers",
  version: 2,
  migrations: [
    (data) => data,
    (data) => {
      if (typeof data !== "object" || data === null) return data;
      const raw = data as Record<string, unknown>;
      const until = Date.now() + PAIRING_NONCE_TTL_MS;
      return {
        ...raw,
        seenNonces: Array.isArray(raw.seenNonces)
          ? raw.seenNonces
              .filter((nonce): nonce is string => typeof nonce === "string")
              .map((nonce) => ({ sender: "", nonce, until }))
          : [],
      };
    },
  ],
  parse(data) {
    if (typeof data !== "object" || data === null) return undefined;
    const raw = data as Record<string, unknown>;
    const list = <S extends z.ZodType>(schema: S, key: string, max: number) =>
      parseRecords(schema, max)(raw[key] ?? []);
    const peers = list(Peer, "peers", 256);
    const pending = list(Pending, "pending", 64);
    const seenNonces = list(SeenNonce, "seenNonces", Number.POSITIVE_INFINITY);
    const audit = list(AuditEvent, "audit", 2048);
    const revokeQueue = list(RevokeNotice, "revokeQueue", 256);
    if (!peers || !pending || !seenNonces || !audit || !revokeQueue) return undefined;
    return {
      value: {
        peers: peers.value,
        pending: pending.value,
        seenNonces: seenNonces.value,
        audit: audit.value,
        revokeQueue: revokeQueue.value,
      },
      dropped:
        peers.dropped + pending.dropped + seenNonces.dropped + audit.dropped + revokeQueue.dropped,
    };
  },
};

/**
 * Six digits both people read off their screens, like a Bluetooth pairing
 * code: SHA-256 over both public keys (sorted, so both sides agree) and the
 * request challenge. A man in the middle would have to hand each side a
 * different key, and then the codes differ.
 */
export function comparisonCode(keyA: string, keyB: string, challengeValue: string): string {
  const [first, second] = [keyA, keyB].sort();
  const digest = createHash("sha256").update(`${first}\n${second}\n${challengeValue}`).digest();
  const digits = String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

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
  #state: SavedState = emptyState();
  #queued = false;
  #chain: Promise<void> = Promise.resolve();

  constructor(
    readonly file?: string,
    initial?: SavedState,
    readonly logger?: Logger,
  ) {
    if (initial) this.#state = initial;
  }

  /** Loads (and migrates) the saved file. Throws only on a newer file or an unreadable one. */
  static async load(file: string, logger?: Logger): Promise<RemotePeerStore> {
    const saved = await loadVersioned(file, REMOTE_PEERS_FILE, logger);
    return new RemotePeerStore(file, saved, logger);
  }

  /** Resolves once every queued write has reached the disk. */
  flush(): Promise<void> {
    return this.#chain;
  }

  snapshot(now = Date.now()) {
    this.#expire(now);
    return {
      peers: this.#state.peers,
      pending: this.#state.pending.map((item) => ({
        ...item,
        code: item.code ?? null,
        peerFingerprint: item.peer?.fingerprint ?? null,
        status: item.acceptedHere
          ? "waiting_for_peer_acceptance"
          : item.acceptedThere
            ? "waiting_for_local_acceptance"
            : "waiting_for_local_acceptance",
      })),
      audit: this.#state.audit.slice(-100),
    };
  }

  /** Pairing notices still to deliver to machines that were revoked while offline. */
  revokeQueue(now = Date.now()): RevokeNotice[] {
    this.#state.revokeQueue = this.#state.revokeQueue.filter(
      (notice) => now - notice.queuedAt < REVOKE_NOTICE_TTL_MS,
    );
    return [...this.#state.revokeQueue];
  }

  queueRevoke(peer: { identity: PublicMachineIdentity; address: string }, now = Date.now()) {
    this.#state.revokeQueue = this.#state.revokeQueue.filter(
      (notice) => notice.machineId !== peer.identity.machineId,
    );
    this.#state.revokeQueue.push({
      machineId: peer.identity.machineId,
      address: peer.address,
      identity: peer.identity,
      queuedAt: now,
    });
    this.#save();
  }

  completeRevoke(machineId: string) {
    this.#state.revokeQueue = this.#state.revokeQueue.filter(
      (notice) => notice.machineId !== machineId,
    );
    this.#save();
  }

  /** Follows a paired machine to a new Tailscale address (or learns its node ID). */
  updatePeerLocation(machineId: string, location: { address?: string; tailnetId?: string }) {
    const peer = this.find(machineId);
    if (!peer) return;
    if (
      (location.address === undefined || location.address === peer.address) &&
      (location.tailnetId === undefined || location.tailnetId === peer.tailnetId)
    )
      return;
    if (location.address !== undefined) peer.address = location.address;
    if (location.tailnetId !== undefined) peer.tailnetId = location.tailnetId;
    this.#save();
  }

  begin(targetInput: unknown, identity: MachineIdentity, now = Date.now()) {
    this.#expire(now);
    const target = Target.parse(targetInput);
    if (this.#state.peers.some((peer) => peer.address === target.address)) {
      throw new Error("This machine is already paired.");
    }
    if (this.#countPending("outgoing") >= MAX_PENDING_PER_DIRECTION)
      throw new Error("Too many pairing requests are waiting; decline or wait for some to expire.");
    if (
      this.#state.pending.some(
        (item) => item.direction === "outgoing" && item.target.address === target.address,
      )
    )
      throw new Error("A pairing request to this machine is already waiting.");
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
    identity: MachineIdentity,
    now = Date.now(),
  ) {
    this.#expire(now);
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
    this.#assertUnused(verified.sender.fingerprint, verified.nonce);
    // A machine we already trust asks again: it most likely revoked us while we were offline.
    // That is a fresh pairing decision for this machine's owner, never an automatic one.
    const repair = this.#state.peers.some(
      (peer) => peer.identity.fingerprint === verified.sender.fingerprint,
    );
    if (this.#state.pending.some((item) => item.id === payload.requestId)) {
      throw new Error("This pairing request was already received.");
    }
    // One waiting request per sender; a newer one replaces it.
    this.#state.pending = this.#state.pending.filter(
      (item) =>
        !(item.direction === "incoming" && item.peer?.fingerprint === verified.sender.fingerprint),
    );
    if (this.#countPending("incoming") >= MAX_PENDING_PER_DIRECTION)
      throw new Error("Too many pairing requests are waiting on this machine.");
    const target = Target.parse({
      tailnetId: verified.sender.machineId,
      address: sourceAddress,
      name: verified.sender.name,
      os: verified.sender.os,
    });
    // Only a request that becomes a waiting entry (one per sender, capped) is remembered.
    this.#recordNonce(verified.sender.fingerprint, verified.nonce, now, PAIRING_NONCE_TTL_MS);
    this.#state.pending.push({
      id: z.uuid().parse(payload.requestId),
      challenge: payload.challenge,
      direction: "incoming",
      target,
      peer: verified.sender,
      expiresAt: payload.expiresAt,
      acceptedHere: false,
      acceptedThere: false,
      code: comparisonCode(identity.publicKey, verified.sender.publicKey, payload.challenge),
      ...(repair ? { repair: true } : {}),
    });
    this.#event(payload.requestId, "displayed", now, verified.sender.name);
    this.#save();
    return { requestId: payload.requestId, name: verified.sender.name, repair };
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
    identity: MachineIdentity,
    now = Date.now(),
  ) {
    const verified = verifyRemoteMessage<PairPayload>(input, {
      now,
      maxAgeMs: PAIR_REQUEST_TTL_MS,
    });
    const payload = verified.payload;
    if (payload.type !== "pair_accept") throw new Error("Expected a pairing acceptance.");
    this.#assertUnused(verified.sender.fingerprint, verified.nonce);
    const pending = this.#pending(payload.requestId, "outgoing", now);
    if (pending.target.address !== sourceAddress || pending.challenge !== payload.challenge) {
      throw new Error("The acceptance does not match this machine's pairing challenge.");
    }
    this.#recordNonce(verified.sender.fingerprint, verified.nonce, now, PAIRING_NONCE_TTL_MS);
    pending.peer = verified.sender;
    pending.code = comparisonCode(identity.publicKey, verified.sender.publicKey, pending.challenge);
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
    nodes: readonly TailnetNodeRef[] = [],
  ) {
    const verified = verifyRemoteMessage<PairPayload>(input, {
      now,
      maxAgeMs: PAIR_REQUEST_TTL_MS,
    });
    const payload = verified.payload;
    if (payload.type !== "pair_commit") throw new Error("Expected a pairing commit.");
    this.#assertUnused(verified.sender.fingerprint, verified.nonce);
    const pending = this.#pending(payload.requestId, "incoming", now);
    if (
      !pending.acceptedHere ||
      pending.target.address !== sourceAddress ||
      pending.challenge !== payload.challenge ||
      pending.peer?.fingerprint !== verified.sender.fingerprint
    ) {
      throw new Error("The commit does not match both local approvals.");
    }
    this.#recordNonce(verified.sender.fingerprint, verified.nonce, now, PAIRING_NONCE_TTL_MS);
    // The initiator chose the node; here all we know is where the commit came from.
    this.#addPeer(pending, now, nodes.find((node) => node.addresses.includes(sourceAddress))?.id);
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
    this.#assertUnused(verified.sender.fingerprint, verified.nonce);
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
    this.#recordNonce(verified.sender.fingerprint, verified.nonce, now, PAIRING_NONCE_TTL_MS);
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
    this.#assertUnused(verified.sender.fingerprint, verified.nonce);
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
    this.#recordNonce(verified.sender.fingerprint, verified.nonce, now, PAIRING_NONCE_TTL_MS);
    this.#state.pending = this.#state.pending.filter((item) => item.id !== pending.id);
    this.#event(pending.id, "denied", now, "the other machine declined pairing");
    this.#save();
    return { requestId: pending.id };
  }

  revoke(machineId: string) {
    const peer = this.#state.peers.find((item) => item.identity.machineId === machineId);
    if (!peer) return undefined;
    this.#state.peers = this.#state.peers.filter((peer) => peer.identity.machineId !== machineId);
    this.#event(randomUUID(), "revoked", Date.now(), peer.identity.name);
    this.#save();
    return peer;
  }

  find(machineId: string) {
    return this.#state.peers.find((peer) => peer.identity.machineId === machineId);
  }

  /**
   * Authenticates ordinary requests against the saved key and the Tailscale source address.
   * A paired machine whose address changed is still found by its (signed) fingerprint, and
   * followed to the new address only if `nodes` (Tailscale's current status) says that address
   * belongs to the node it was paired from.
   */
  authenticate(
    input: unknown,
    sourceAddress: string,
    now = Date.now(),
    nodes: readonly TailnetNodeRef[] = [],
  ) {
    const notPaired = () => new Error("This Tailscale machine is not paired with Baton.");
    const known = this.#state.peers.find((item) => item.address === sourceAddress);
    if (known) {
      const verified = verifyRemoteMessage(input, { now, expectedPeer: known.identity });
      this.#assertUnused(verified.sender.fingerprint, verified.nonce);
      this.#recordNonce(verified.sender.fingerprint, verified.nonce, now, ORDINARY_NONCE_TTL_MS);
      return verified;
    }
    if (!isTailscaleAddress(sourceAddress)) throw notPaired();
    let verified: ReturnType<typeof verifyRemoteMessage>;
    try {
      verified = verifyRemoteMessage(input, { now });
    } catch {
      throw notPaired();
    }
    const peer = this.#state.peers.find(
      (item) =>
        item.identity.fingerprint === verified.sender.fingerprint &&
        item.identity.machineId === verified.sender.machineId &&
        item.identity.publicKey === verified.sender.publicKey,
    );
    const node = peer?.tailnetId ? nodes.find((item) => item.id === peer.tailnetId) : undefined;
    if (!peer || !node?.addresses.includes(sourceAddress)) throw notPaired();
    this.#assertUnused(verified.sender.fingerprint, verified.nonce);
    this.#recordNonce(verified.sender.fingerprint, verified.nonce, now, ORDINARY_NONCE_TTL_MS);
    peer.address = sourceAddress;
    this.#save();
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

  /** Refuses a nonce this sender already used. Reads only: nothing is stored for an unbound message. */
  #assertUnused(sender: string, nonce: string) {
    const used = this.#state.seenNonces.some(
      (seen) => seen.nonce === nonce && (seen.sender === sender || seen.sender === ""),
    );
    if (used) throw new Error("This signed request was already used.");
  }

  /** Remembers a nonce of a message that matched a known peer or pending request. */
  #recordNonce(sender: string, nonce: string, now: number, ttlMs: number) {
    const live = this.#state.seenNonces.filter((seen) => seen.until > now);
    live.push({ sender, nonce, until: now + ttlMs });
    // One sender can only push out its own oldest entries.
    let own = live.filter((seen) => seen.sender === sender).length;
    this.#state.seenNonces = live.filter(
      (seen) => seen.sender !== sender || own-- <= MAX_NONCES_PER_SENDER,
    );
    this.#save();
  }

  #countPending(direction: "incoming" | "outgoing") {
    return this.#state.pending.filter((item) => item.direction === direction).length;
  }

  #expire(now: number) {
    const expired = this.#state.pending.filter((item) => item.expiresAt <= now);
    if (!expired.length) return;
    this.#state.pending = this.#state.pending.filter((item) => item.expiresAt > now);
    for (const item of expired) this.#event(item.id, "expired", now);
    this.#save();
  }

  #addPeer(pending: z.infer<typeof Pending>, now: number, learnedTailnetId?: string) {
    if (!pending.peer) throw new Error("The paired identity is unavailable.");
    this.#state.peers = this.#state.peers.filter(
      (peer) => peer.identity.machineId !== pending.peer?.machineId,
    );
    this.#state.peers.push({
      identity: pending.peer as PublicMachineIdentity,
      address: pending.target.address,
      // An outgoing request chose the node; an incoming one learned it from Tailscale's status at commit.
      ...(pending.direction === "outgoing"
        ? { tailnetId: pending.target.tailnetId }
        : learnedTailnetId
          ? { tailnetId: learnedTailnetId }
          : {}),
      pairedAt: new Date(now).toISOString(),
    });
    this.#state.revokeQueue = this.#state.revokeQueue.filter(
      (notice) => notice.machineId !== pending.peer?.machineId,
    );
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
    const file = this.file;
    if (!file || this.#queued) return;
    this.#queued = true;
    this.#chain = this.#chain.then(async () => {
      this.#queued = false;
      try {
        await saveVersioned(file, REMOTE_PEERS_FILE.version, this.#state);
      } catch (error) {
        this.logger?.warn({ error }, "could not save the remote peers file");
      }
    });
  }
}
