import type { BatonEvent } from "@baton/core";
import { describe, expect, it } from "vitest";
import { MemoryEventLog } from "../src/event-log.js";
import { Hub } from "../src/hub.js";
import { LocalSessions } from "../src/local-sessions.js";
import { createServer } from "../src/server.js";
import { silent } from "./helpers.js";

describe("local session publication", () => {
  it("keeps Santaro history private until a direct loopback viewer publishes it", async () => {
    const hub = new Hub({
      log: new MemoryEventLog({ maxBytes: 1024 * 1024 }),
      activeWindowMs: 100_000,
      logger: silent,
    });
    const catalog = new LocalSessions(silent, hub);
    const id = "santaro:00000000-0000-4000-8000-000000000001";
    const output: BatonEvent = {
      id: `${id}:1`,
      agent: "agy",
      sessionId: id,
      projectPath: "/home/dev/project",
      ts: new Date().toISOString(),
      seq: 1,
      kind: "reply",
      text: "private checkpoint",
      meta: { santaroKind: "stdout", category: "research_architecture_or_review" },
    };
    const token = "team-token-for-test";
    const app = await createServer(hub, silent, {
      access: { kind: "team", token },
      localSessions: catalog,
    });
    const headers = { host: "127.0.0.1", authorization: `Bearer ${token}` };
    const publishUrl = `/local/sessions/${encodeURIComponent(id)}/publish`;
    try {
      await catalog.publish([output]);

      expect(hub.sessions()).toEqual([]);
      expect(
        (await app.inject({ url: "/local/sessions", headers })).json().sessions[0].sessionId,
      ).toBe(id);
      expect(
        (await app.inject({ url: "/local/sessions", headers, remoteAddress: "100.65.0.1" }))
          .statusCode,
      ).toBe(404);
      const forged = await app.inject({
        method: "POST",
        url: publishUrl,
        headers: { ...headers, "cf-connecting-ip": "203.0.113.4" },
        payload: { x: 30, y: 40 },
      });
      expect(forged.statusCode).toBe(404);
      expect(hub.sessionEvents(id)).toEqual([]);

      const result = await app.inject({
        method: "POST",
        url: publishUrl,
        headers,
        payload: { x: 30, y: 40 },
      });
      expect(result.statusCode).toBe(204);
      expect(hub.canvasPositions()[`session:${id}`]).toEqual({ x: 30, y: 40 });
      expect(hub.sessionEvents(id).map((event) => event.text)).toEqual(["private checkpoint"]);

      await catalog.publish([{ ...output, id: `${id}:2`, seq: 2, text: "live continuation" }]);
      expect(hub.sessionEvents(id).map((event) => event.text)).toEqual([
        "private checkpoint",
        "live continuation",
      ]);
    } finally {
      await app.close();
      await catalog.close();
    }
  });
});
