import type { SessionInfo } from "@baton/core";
import { useEffect, useState } from "react";
import { latestOnly } from "../lib/latest-only.js";
import { fetchSessions } from "../lib/sessions.js";

export type SessionsState = {
  sessions: SessionInfo[];
  error?: string;
  loaded: boolean;
};

export function useSessions(refreshKey: string, intervalMs = 5000): SessionsState {
  const [state, setState] = useState<SessionsState>({ sessions: [], loaded: false });
  useEffect(() => {
    void refreshKey;
    const controller = new AbortController();
    const load = latestOnly(
      () => fetchSessions(controller.signal),
      (sessions) => setState({ sessions, loaded: true }),
      (err: unknown) => {
        if (controller.signal.aborted) return;
        const error = err instanceof Error ? err.message : String(err);
        setState((s) => ({ ...s, loaded: true, error }));
      },
    );
    void load();
    const timer = setInterval(load, intervalMs);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [refreshKey, intervalMs]);
  return state;
}
