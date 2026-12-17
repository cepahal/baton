import type {
  BatonEvent,
  CanvasPoint,
  SantaroClaims,
  SantaroUsage,
  SessionInfo,
} from "@baton/core";
import { useEffect, useState } from "react";
import { batonFetch } from "../lib/mcp-app.js";

export function useLocalPoll<T>(path: string | undefined, delay: number): T | undefined {
  const [result, setResult] = useState<{ path: string; data: T }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await batonFetch(path, { signal: controller.signal, cache: "no-store" });
        if (response.ok) setResult({ path, data: (await response.json()) as T });
        if (response.status === 404) return;
      } catch {
        // The daemon may still be starting.
      }
      if (!controller.signal.aborted) next = setTimeout(poll, delay);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(next);
    };
  }, [path, delay]);
  return result?.path === path ? result?.data : undefined;
}

export function useLocalSessions(): SessionInfo[] {
  return useLocalPoll<{ sessions: SessionInfo[] }>("/local/sessions", 1500)?.sessions ?? [];
}

export function useLocalUsage(enabled: boolean) {
  return useLocalPoll<SantaroUsage>(enabled ? "/local/santaro/usage" : undefined, 3000);
}

export function useLocalClaims(enabled: boolean) {
  return useLocalPoll<SantaroClaims>(enabled ? "/local/santaro/claims" : undefined, 2000);
}

export function useLocalHistory(id: string | undefined) {
  return useLocalPoll<{ history: BatonEvent[]; output: BatonEvent[] }>(
    id ? `/local/sessions/${encodeURIComponent(id)}` : undefined,
    1000,
  );
}

export async function publishLocalSession(id: string, point: CanvasPoint): Promise<void> {
  const response = await batonFetch(`/local/sessions/${encodeURIComponent(id)}/publish`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(point),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    throw new Error(body?.error ?? "Baton could not publish this local session.");
  }
}
