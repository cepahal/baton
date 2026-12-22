import { z } from "zod";
import { DaemonName } from "../protocol.js";

export const MachineId = z.string().regex(/^[0-9a-f]{32}$/);
export type MachineId = z.infer<typeof MachineId>;

export const PAIRING_CODE_TTL_MS = 10 * 60_000;

export const Pairing = z.object({ name: DaemonName, machine: MachineId });
export type Pairing = z.infer<typeof Pairing>;

export const PairRequest = Pairing;
export type PairRequest = z.infer<typeof PairRequest>;

export const PairCodeResponse = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type PairCodeResponse = z.infer<typeof PairCodeResponse>;

export const PairClaimRequest = z.object({ code: z.string().min(1).max(128) });
export type PairClaimRequest = z.infer<typeof PairClaimRequest>;

export const MeResponse = z.object({
  local: z.boolean(),
  pairing: Pairing.nullable(),
});
export type MeResponse = z.infer<typeof MeResponse>;
