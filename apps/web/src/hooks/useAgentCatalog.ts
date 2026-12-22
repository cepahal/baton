import { AgentCatalog, type AgentCatalogData } from "@baton/core";
import { useCallback, useEffect, useState } from "react";
import { batonFetch } from "../lib/mcp-app.js";

export function useAgentCatalog(enabled = true) {
  const [catalog, setCatalog] = useState<AgentCatalogData>();
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const response = await batonFetch("/local/agents", { cache: "no-store" });
      if (!response.ok) return;
      const loaded = AgentCatalog.parse(await response.json());
      setCatalog(loaded);
      setError(loaded.error ?? "");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load installed agents.");
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [enabled, refresh]);

  const update = useCallback(async (selected: string[], orchestrator?: string | null) => {
    try {
      const response = await batonFetch("/local/agents", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ selected, ...(orchestrator !== undefined ? { orchestrator } : {}) }),
      });
      const body: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message =
          typeof body === "object" && body !== null && "error" in body
            ? String(body.error)
            : "Could not save agent selection.";
        throw new Error(message);
      }
      const next = AgentCatalog.parse(body);
      setCatalog(next);
      setError("");
      return next;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Could not save agent selection.";
      setError(message);
      throw reason;
    }
  }, []);

  return { catalog, error, refresh, update };
}
