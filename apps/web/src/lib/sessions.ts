import { type SessionInfo, SessionsResponse } from "@baton/core";
import { batonFetch } from "./mcp-app.js";

export async function fetchSessions(signal?: AbortSignal): Promise<SessionInfo[]> {
  const res = await batonFetch("/sessions", signal ? { signal } : {});
  if (res.status === 401) {
    globalThis.location?.assign("/login");
    throw new Error("Not signed in to the team server");
  }
  if (!res.ok) throw new Error(`GET /sessions failed: HTTP ${res.status}`);
  return SessionsResponse.parse(await res.json()).sessions;
}

export async function deleteSession(sessionId: string): Promise<void> {
  const res = await batonFetch(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404)
    throw new Error(`Couldn't delete the session: HTTP ${res.status}`);
}

export function defaultSocketUrl(location: Pick<Location, "protocol" | "host">): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}
