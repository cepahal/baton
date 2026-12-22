import {
  type CanvasPositions,
  CanvasResponse,
  type DomainLabel,
  type SessionInfo,
} from "@baton/core";
import { batonFetch } from "./mcp-app.js";

export async function fetchCanvas(signal?: AbortSignal): Promise<CanvasPositions> {
  const res = await batonFetch("/canvas", signal ? { signal } : {});
  if (!res.ok) throw new Error(`GET /canvas failed: HTTP ${res.status}`);
  return CanvasResponse.parse(await res.json()).positions;
}

export async function saveCanvas(
  positions: CanvasPositions,
  removed: readonly string[] = [],
): Promise<void> {
  const res = await batonFetch("/canvas/positions", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(removed.length > 0 ? { positions, removed } : { positions }),
  });
  if (!res.ok) throw new Error(`PUT /canvas/positions failed: HTTP ${res.status}`);
}

export async function saveDomain(
  session: Pick<SessionInfo, "sessionId">,
  label: DomainLabel | null,
  personal = false,
): Promise<void> {
  const res = await batonFetch(
    `${personal ? "/local" : ""}/sessions/${encodeURIComponent(session.sessionId)}/domain`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label }),
    },
  );
  if (!res.ok) throw new Error(`Setting the domain failed: HTTP ${res.status}`);
}
