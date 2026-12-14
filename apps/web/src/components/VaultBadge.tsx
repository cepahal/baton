import { LocalVaultStatus } from "@baton/core";
import { useCallback, useEffect, useState } from "react";
import { batonFetch } from "../lib/mcp-app.js";
import { hasDesktopBridge, postPickRequest, subscribePicked } from "../lib/picker.js";

/**
 * Corner indicator for the Obsidian reference vault the orchestrator searches
 * (through Keegan's graph) before spending tokens on code. Offers a folder
 * picker when none is connected.
 */
export function VaultBadge() {
  const [status, setStatus] = useState<LocalVaultStatus>();
  const [error, setError] = useState<string>();

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await batonFetch("/local/vault", {
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) return;
      const parsed = LocalVaultStatus.safeParse(await response.json());
      if (parsed.success) setStatus(parsed.data);
    } catch {
      /* The daemon may still be starting. */
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = setInterval(() => void load(controller.signal), 15_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  const choose = useCallback(
    async (path: string) => {
      setError(undefined);
      const response = await batonFetch("/local/vault", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      if (!response.ok) {
        setError("That folder can't be used as a vault.");
        return;
      }
      await load();
    },
    [load],
  );

  useEffect(
    () =>
      subscribePicked((picked) => {
        const path = picked.paths[0];
        if (path) void choose(path);
      }, "vault"),
    [choose],
  );

  if (!status) return null;
  const pick = () => {
    if (hasDesktopBridge() && postPickRequest("folder", "vault")) return;
    const path = window.prompt("Full path to your Obsidian vault folder");
    if (path?.trim()) void choose(path.trim());
  };

  if (!status.connected)
    return (
      <div className="vault-badge is-missing">
        <button type="button" onClick={pick} title="The orchestrator reads project notes from it">
          <span className="vault-dot" aria-hidden="true" />
          Choose reference vault
        </button>
        {error && <small role="alert">{error}</small>}
      </div>
    );

  const name = status.vault?.split(/[\\/]/).filter(Boolean).pop() ?? "Vault";
  const detail = status.graph
    ? `Keegan graph search on · ${status.projects} indexed projects`
    : "No Keegan graph server found: workers read notes directly";
  return (
    <div className={`vault-badge${status.graph ? " is-connected" : " is-partial"}`}>
      <button
        type="button"
        onClick={pick}
        title={`${status.vault}\n${detail}\nClick to choose a different vault.`}
        aria-label={`Reference vault ${name}. ${detail}. Choose a different vault.`}
      >
        <span className="vault-dot" aria-hidden="true" />
        {name}
        <span className="vault-meta">{status.graph ? "graph" : "notes"}</span>
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
