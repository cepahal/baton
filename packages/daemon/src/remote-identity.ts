import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { arch, hostname, platform } from "node:os";
import { dirname } from "node:path";
import { z } from "zod";

const PublicIdentity = z.object({
  machineId: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().min(1).max(128),
  os: z.string().min(1).max(64),
  arch: z.string().min(1).max(64),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  publicKey: z.string().min(1).max(2048),
});
const IdentityFile = PublicIdentity.extend({ privateKey: z.string().min(1).max(4096) });
const Envelope = z.object({
  version: z.literal(1),
  sender: PublicIdentity,
  issuedAt: z.number().int().nonnegative(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/),
  payload: z.unknown(),
  signature: z.string().min(1).max(2048),
});

export type PublicMachineIdentity = z.infer<typeof PublicIdentity>;
export type MachineIdentity = PublicMachineIdentity & { privateKey: string };
export type SignedEnvelope = z.infer<typeof Envelope>;
export const SIGNED_MESSAGE_MAX_AGE_MS = 120_000;
/** How far a sender's clock may run ahead of ours (the past side is `maxAgeMs`). */
export const SIGNED_MESSAGE_FUTURE_SKEW_MS = 120_000;

function keyFingerprint(publicKey: string): string {
  return createHash("sha256")
    .update(createPublicKey(publicKey).export({ type: "spki", format: "der" }))
    .digest("hex");
}

function publicIdentity(identity: MachineIdentity): PublicMachineIdentity {
  const { privateKey: _secret, ...publicPart } = identity;
  return publicPart;
}

/** Recursively orders object keys by code unit so every machine signs the same bytes. */
export function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      // Plain UTF-16 code-unit order: locale collation would make signatures differ per machine.
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => [key, stable(nested)]),
  );
}

function signingBytes(message: Omit<SignedEnvelope, "signature">): Buffer {
  return Buffer.from(JSON.stringify(stable(message)), "utf8");
}

function generatedIdentity(name: string, os: string, architecture: string): MachineIdentity {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  return {
    machineId: keyFingerprint(publicKey).slice(0, 32),
    name,
    os,
    arch: architecture,
    fingerprint: keyFingerprint(publicKey),
    publicKey,
    privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** Creates a persistent Ed25519 identity. An unreadable existing key fails closed. */
export function loadMachineIdentity(
  file: string,
  machine: { name?: string; os?: string; arch?: string } = {},
): MachineIdentity {
  const current = machine.name ?? hostname();
  const operatingSystem = machine.os ?? platform();
  const architecture = machine.arch ?? arch();
  if (existsSync(file)) {
    const stored = IdentityFile.parse(JSON.parse(readFileSync(file, "utf8")));
    const publicKey = createPublicKey(stored.privateKey)
      .export({ type: "spki", format: "pem" })
      .toString();
    if (publicKey !== stored.publicKey || keyFingerprint(publicKey) !== stored.fingerprint) {
      throw new Error("The saved machine identity key is inconsistent; re-pair this machine.");
    }
    return { ...stored, name: current, os: operatingSystem, arch: architecture };
  }
  const identity = generatedIdentity(current, operatingSystem, architecture);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(identity), { mode: 0o600, flush: true });
  renameSync(temporary, file);
  return identity;
}

export function signRemoteMessage(
  identity: MachineIdentity,
  payload: unknown,
  now = Date.now(),
): SignedEnvelope {
  const unsigned = {
    version: 1 as const,
    sender: publicIdentity(identity),
    issuedAt: now,
    nonce: randomBytes(24).toString("base64url"),
    payload,
  };
  return {
    ...unsigned,
    signature: sign(null, signingBytes(unsigned), createPrivateKey(identity.privateKey)).toString(
      "base64url",
    ),
  };
}

export function verifyRemoteMessage<T = unknown>(
  input: unknown,
  options: { now?: number; maxAgeMs?: number; expectedPeer?: PublicMachineIdentity } = {},
): { sender: PublicMachineIdentity; payload: T; nonce: string } {
  const parsed = Envelope.parse(input);
  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? SIGNED_MESSAGE_MAX_AGE_MS;
  const skewMs = parsed.issuedAt - now;
  if (skewMs > SIGNED_MESSAGE_FUTURE_SKEW_MS || -skewMs > maxAge) {
    const seconds = Math.round(Math.abs(skewMs) / 1000);
    throw new Error(
      `The signed request is expired or the clocks disagree: the sender's clock is ${seconds}s ${skewMs > 0 ? "ahead of" : "behind"} this machine (allowed: ${Math.round(SIGNED_MESSAGE_FUTURE_SKEW_MS / 1000)}s ahead, ${Math.round(maxAge / 1000)}s behind).`,
    );
  }
  if (keyFingerprint(parsed.sender.publicKey) !== parsed.sender.fingerprint) {
    throw new Error("The sender fingerprint does not match its public key.");
  }
  if (
    options.expectedPeer &&
    (parsed.sender.machineId !== options.expectedPeer.machineId ||
      parsed.sender.fingerprint !== options.expectedPeer.fingerprint)
  ) {
    throw new Error("The request was signed by a different machine identity.");
  }
  const { signature: _signature, ...unsigned } = parsed;
  const valid = verify(
    null,
    signingBytes(unsigned),
    createPublicKey(parsed.sender.publicKey),
    Buffer.from(parsed.signature, "base64url"),
  );
  if (!valid) throw new Error("The remote request signature is invalid.");
  return { sender: parsed.sender, payload: parsed.payload as T, nonce: parsed.nonce };
}
