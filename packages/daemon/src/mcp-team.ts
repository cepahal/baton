import { readCookie } from "./auth.js";
import type { McpTeam } from "./mcp-app.js";
import { requestPairLink } from "./pair-client.js";
import { PAIR_COOKIE } from "./pairing-store.js";
import { httpBase } from "./remote-blobs.js";

/** Give the embedded viewer the same machine-bound handoff permissions as a paired browser. */
export function mcpTeam(options: {
  server: string;
  token: string;
  name: string;
  machine: string;
}): McpTeam {
  const origin = httpBase(options.server);
  const authorization = `Bearer ${options.token}`;
  let pairing: Promise<string> | undefined;
  async function pair() {
    const result = await requestPairLink(options, (url, init) =>
      fetch(url, { ...init, redirect: "error" }),
    );
    if (!result.ok) throw new Error("Could not pair the Baton MCP App.");
    const response = await fetch(`${origin}/pair/claim`, {
      method: "POST",
      redirect: "error",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ code: new URL(result.link.url).hash.slice(1) }),
      signal: AbortSignal.timeout(8_000),
    });
    const id = readCookie(response.headers.get("set-cookie") ?? undefined, PAIR_COOKIE);
    if (!response.ok || !id) throw new Error("Could not claim the Baton MCP App pairing.");
    return id;
  }
  return {
    name: options.name,
    async request(path, init, paired) {
      const headers = new Headers(init?.headers);
      headers.set("authorization", authorization);
      if (paired) {
        pairing ??= pair().catch((error: unknown) => {
          pairing = undefined;
          throw error;
        });
        headers.set("cookie", `${PAIR_COOKIE}=${await pairing}`);
      }
      const response = await fetch(`${origin}${path}`, {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(paired ? 70_000 : 5_000),
      });
      if (paired && (response.status === 401 || response.status === 403)) pairing = undefined;
      return response;
    },
  };
}
