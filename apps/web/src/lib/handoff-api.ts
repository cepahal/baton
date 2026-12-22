import {
  type Handoff,
  HandoffAnswerError,
  type HandoffCreate,
  HandoffDraft,
  type HandoffDraftRequest,
  HandoffResponse,
  HandoffsResponse,
  HandoffView,
  MeResponse,
} from "@baton/core";
import { z } from "zod";
import { batonFetch } from "./mcp-app.js";

async function failure(res: Response, what: string): Promise<Error> {
  const body: unknown = await res.json().catch(() => undefined);
  const parsed = z.object({ error: z.string() }).safeParse(body);
  return new Error(parsed.success ? parsed.data.error : `${what} failed: HTTP ${res.status}`);
}

export async function draftHandoff(
  request: HandoffDraftRequest,
  signal?: AbortSignal,
): Promise<HandoffDraft> {
  const res = await batonFetch("/handoffs/draft", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw await failure(res, "Drafting the handoff");
  return HandoffDraft.parse(await res.json());
}

export async function sendHandoff(body: z.input<typeof HandoffCreate>): Promise<Handoff> {
  const res = await batonFetch("/handoffs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await failure(res, "Sending the handoff");
  return HandoffResponse.parse(await res.json()).handoff;
}

export async function fetchHandoffs(signal?: AbortSignal): Promise<Handoff[]> {
  const res = await batonFetch("/handoffs", signal ? { signal } : {});
  if (!res.ok) throw await failure(res, "Loading handoffs");
  return HandoffsResponse.parse(await res.json()).handoffs;
}

export async function fetchHandoffView(id: string, signal?: AbortSignal): Promise<HandoffView> {
  const res = await batonFetch(`/handoffs/${encodeURIComponent(id)}`, {
    headers: { accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw await failure(res, "Loading the handoff");
  return HandoffView.parse(await res.json());
}

export type AcceptResult =
  | { ok: true; handoff: Handoff }
  | { ok: false; error: string; needFolder: boolean };

export async function acceptHandoff(id: string, folder?: string): Promise<AcceptResult> {
  const res = await batonFetch(`/handoffs/${encodeURIComponent(id)}/accept`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(folder ? { folder } : {}),
  });
  const body: unknown = await res.json().catch(() => undefined);
  if (res.ok) return { ok: true, handoff: HandoffResponse.parse(body).handoff };
  const parsed = HandoffAnswerError.safeParse(body);
  return {
    ok: false,
    error: parsed.success ? parsed.data.error : `Accepting failed: HTTP ${res.status}`,
    needFolder: parsed.success && parsed.data.needFolder === true,
  };
}

export async function declineHandoff(id: string, note?: string): Promise<Handoff> {
  const res = await batonFetch(`/handoffs/${encodeURIComponent(id)}/decline`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(note ? { note } : {}),
  });
  if (!res.ok) throw await failure(res, "Declining");
  return HandoffResponse.parse(await res.json()).handoff;
}

export async function fetchMe(signal?: AbortSignal): Promise<MeResponse> {
  const res = await batonFetch("/me", signal ? { signal } : {});
  if (!res.ok) throw await failure(res, "Loading who you are");
  return MeResponse.parse(await res.json());
}

export async function claimPairing(code: string): Promise<MeResponse> {
  const res = await batonFetch("/pair/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!res.ok) throw await failure(res, "Pairing");
  return MeResponse.parse(await res.json());
}

export function isForMe(handoff: Pick<Handoff, "to">, me: MeResponse | undefined): boolean {
  if (!me) return false;
  if (me.local) return true;
  return me.pairing !== null && handoff.to.daemon === me.pairing.name;
}

export function mergeHandoffs(list: readonly Handoff[], update: Handoff): Handoff[] {
  const held = list.find((h) => h.id === update.id);
  if (held && held.updatedAt > update.updatedAt) return [...list];
  const rest = list.filter((h) => h.id !== update.id);
  return [update, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const SENDER_KEY = "baton.handoff.sender";

export function loadSender(storage: Pick<Storage, "getItem"> | undefined): string {
  try {
    return storage?.getItem(SENDER_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveSender(storage: Pick<Storage, "setItem"> | undefined, name: string): void {
  try {
    storage?.setItem(SENDER_KEY, name);
  } catch {}
}
