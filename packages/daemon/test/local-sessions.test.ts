import type { BatonEvent } from "@baton/core";
import { describe, expect, it } from "vitest";
import { MemoryEventLog } from "../src/event-log.js";
import { Hub } from "../src/hub.js";
import { LocalSessions } from "../src/local-sessions.js";
import { createServer } from "../src/server.js";
import { silent } from "./helpers.js";

describe("local session publication", () => {
  it("restores separate prompt and orchestrator cards and histories", async () => {
    const hub = new Hub({
      log: new MemoryEventLog({ maxBytes: 1024 * 1024 }),
      activeWindowMs: 100_000,
      logger: silent,
    });
    const catalog = new LocalSessions(silent, hub);
    const runId = "00000000-0000-4000-8000-000000000009";
    const run = {
      id: runId,
      title: "Fix UI",
      cwd: "/work/app",
      agent: "codex" as const,
      model: "gpt-5.6-luna",
      effort: "medium",
      selectedAgents: [],
      state: "running" as const,
      resumed: false,
      promptSession: true,
    };
    const event = (sessionId: string, kind: BatonEvent["kind"], text: string): BatonEvent => ({
      id: `${sessionId}:${kind}`,
      sessionId,
      agent: "codex",
      projectPath: run.cwd,
      ts: new Date().toISOString(),
      seq: kind === "prompt" ? 1 : 2,
      kind,
      text,
      meta: {},
    });
    const promptId = `santaro-prompt:${runId}`;
    const agentId = `santaro-orchestrator:${runId}`;
    catalog.conversations.record(run, event(promptId, "prompt", "Fix UI"));
    catalog.conversations.record(run, event(agentId, "system", "Starting Luna"));
    try {
      await catalog.publish([
        {
          ...event(agentId, "system", "Worker completed"),
          id: "worker-status",
          meta: {
            santaro: { role: "orchestrator", title: "Orchestrator" },
          },
        },
      ]);
      expect(catalog.list().map((item) => item.sessionId)).toEqual(
        expect.arrayContaining([promptId, agentId]),
      );
      expect(catalog.history(promptId).map((item) => item.text)).toEqual(["Fix UI"]);
      expect(catalog.history(agentId).map((item) => item.text)).toContain("Starting Luna");
      expect(
        catalog.list().find((item) => item.sessionId === agentId)?.santaro?.parentSessionId,
      ).toBe(promptId);
    } finally {
      await catalog.close();
    }
  });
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

describe("Baton MCP App bridge", () => {
  it("keeps personal notes and history local and resumes the team feed after its cursor", async () => {
    const hub = new Hub({
      log: new MemoryEventLog({ maxBytes: 1024 * 1024 }),
      activeWindowMs: 100_000,
      logger: silent,
    });
    const catalog = new LocalSessions(silent, hub);
    const app = await createServer(hub, silent, { localSessions: catalog });
    const headers = { host: "127.0.0.1", "x-baton-mcp-app": "1" };
    const id = "santaro:00000000-0000-4000-8000-000000000001";
    const event: BatonEvent = {
      id: `${id}:1`,
      agent: "codex",
      sessionId: id,
      projectPath: "/home/dev/project",
      ts: new Date().toISOString(),
      seq: 1,
      kind: "reply",
      text: "Partial stdout",
      meta: { santaroKind: "stdout" },
    };
    const action = (payload: object) =>
      app.inject({
        url: "/mcp-app/action",
        method: "POST",
        headers,
        payload,
      });
    const sync = (query = "") => app.inject({ url: `/mcp-app/state${query}`, headers });
    try {
      await catalog.publish([event]);
      const initial = (await sync()).json();
      expect(initial.localSessions[0].sessionId).toBe(id);
      expect(initial.sessions).toEqual([]);
      expect((await action({ action: "history", id })).json().output[0].text).toBe(event.text);
      expect(
        (
          await app.inject({
            url: "/mcp-app/state",
            headers: { ...headers, "x-forwarded-for": "203.0.113.10" },
          })
        ).statusCode,
      ).toBe(404);

      expect(
        (
          await action({
            action: "add_note",
            personal: true,
            body: { x: 0, y: 0, color: "yellow", sessionId: id, text: "Personal" },
          })
        ).statusCode,
      ).toBe(201);
      expect((await action({ action: "publish", id, body: { x: 50, y: 75 } })).statusCode).toBe(
        204,
      );
      const published = (await sync()).json();
      expect(published.positions[`session:${id}`]).toEqual({ x: 50, y: 75 });
      expect(published.personalNotes[0].text).toBe("Personal");
      expect(published.notes).toEqual([]);
      expect(published.events[0].event.text).toBe(event.text);

      await catalog.publish([{ ...event, id: `${id}:2`, seq: 2, text: "More stdout" }]);
      const since = (await sync(`?epoch=${published.epoch}&after=${published.lastSeq}`)).json();
      expect(since.events.map((entry: { event: BatonEvent }) => entry.event.text)).toEqual([
        "More stdout",
      ]);
    } finally {
      await app.close();
      await catalog.close();
    }
  });
});
