import { LocalVaultStatus } from "@baton/core";
import { useEffect, useState } from "react";
import type { ConnectionState } from "../lib/connection.js";
import { batonFetch } from "../lib/mcp-app.js";

type Props = {
  connection: ConnectionState;
  now: number;
  onRetry(): void;
  /** Team hub failure reported by the daemon, if any. */
  teamError?: string | undefined;
  /** Whether this viewer can reach the local daemon's /local routes. */
  local: boolean;
};

/**
 * The one connection indicator, next to the Baton logo. Green when every
 * connection is healthy, red otherwise; hovering lists what is disconnected.
 */
export function StatusDot({ connection, now, onRetry, teamError, local }: Props) {
  const vault = useVaultStatus(local);
  const problems: string[] = [];
  if (connection.status !== "open") problems.push(`Daemon: ${describe(connection, now)}`);
  if (connection.gaps > 0) problems.push(`Daemon dropped ${connection.gaps} event gap(s)`);
  if (teamError) problems.push(`Team hub: ${teamError}`);
  if (vault && !vault.connected) problems.push("Reference vault: none chosen");
  else if (vault && !vault.graph) problems.push("Keegan graph server: not found");
  const ok = problems.length === 0;
  const title = ok
    ? "All connections healthy: daemon, team hub, vault"
    : `Disconnected:\n${problems.join("\n")}`;
  return (
    <button
      type="button"
      className={`status-dot${ok ? " is-ok" : connection.status === "open" ? " is-warn" : " is-bad"}`}
      aria-live="polite"
      aria-label={title}
      title={title}
      onClick={connection.status === "reconnecting" ? onRetry : undefined}
    />
  );
}

function useVaultStatus(enabled: boolean): LocalVaultStatus | undefined {
  const [status, setStatus] = useState<LocalVaultStatus>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await batonFetch("/local/vault", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) return;
        const parsed = LocalVaultStatus.safeParse(await response.json());
        if (parsed.success) setStatus(parsed.data);
      } catch {
        /* The daemon may still be starting. */
      }
    };
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [enabled]);
  return status;
}

function describe(state: ConnectionState, now: number): string {
  switch (state.status) {
    case "open":
      return "connected";
    case "connecting":
      return "connecting…";
    case "stopped":
      return "disconnected";
    case "reconnecting": {
      if (state.retryAt === undefined) return "reconnecting…";
      const s = Math.max(0, Math.ceil((state.retryAt - now) / 1000));
      return s > 0 ? `reconnecting in ${s}s (click to retry)` : "reconnecting…";
    }
  }
}
