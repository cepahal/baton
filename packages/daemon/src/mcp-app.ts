import { BlobId, NOTE_FILE_MAX_BYTES, NoteCreate, NotePatch } from "@baton/core";
import { z } from "zod";
import { isDirectLoopback } from "./auth.js";
import type { BatonApp } from "./handoff-routes.js";
import type { Hub } from "./hub.js";
import type { LocalSessions } from "./local-sessions.js";
import type { ServerOptions } from "./server.js";

const Cursor = z.object({
  epoch: z.string().optional(),
  after: z.coerce.number().int().nonnegative().default(0),
});
const Action = z
  .object({
    action: z.enum([
      "history",
      "delegate",
      "publish",
      "move",
      "domain",
      "local_domain",
      "remove_session",
      "add_note",
      "edit_note",
      "remove_note",
      "blob_read",
      "blob_upload",
      "draft",
      "send",
      "review",
      "accept",
      "decline",
      "agent_selection",
      "local",
    ]),
    id: z.string().min(1).max(1024).nullish(),
    body: z.unknown().optional(),
    personal: z.boolean().default(false),
  })
  .strict();

export type McpTeam = {
  name: string;
  request(path: string, init?: RequestInit, paired?: boolean): Promise<Response>;
};

function hubState(hub: Hub, options: ServerOptions, cursor: z.infer<typeof Cursor>) {
  const after = cursor.epoch === hub.epoch && cursor.after <= hub.seq ? cursor.after : 0;
  const page = hub.entries(after, 128);
  // A few individual events can be large. Always advance by at least one event.
  let bytes = 0;
  const events = page.events.filter((entry, index) => {
    bytes += Buffer.byteLength(JSON.stringify(entry));
    return index === 0 || bytes <= 384 * 1024;
  });
  return {
    ...page,
    events,
    sessions: hub.sessions(),
    positions: hub.canvasPositions(),
    notes: hub.notes.all(),
    handoffs: (options.handoffs?.list() ?? []).map(
      ({ id, kind, status, sender, from, to, createdAt, updatedAt }) => ({
        id,
        kind,
        status,
        sender,
        from,
        to,
        createdAt,
        updatedAt,
      }),
    ),
    teammates: options.ingestRoute?.connectedNames() ?? [],
  };
}

/** Local routes the embedded panel may reach: Files map, shared compute, vault, claims. */
const LOCAL_ROUTE = /^\/local\/(?:graph|remote|vault|santaro\/claims)(?:[/?]|$)/;
const LocalRequest = z.object({
  method: z.enum(["GET", "POST", "PUT", "DELETE"]).default("GET"),
  body: z.unknown().optional(),
});

function route(action: z.infer<typeof Action>) {
  if (action.action === "local") {
    const request = LocalRequest.safeParse(action.body ?? {});
    if (!request.success || !action.id || !LOCAL_ROUTE.test(action.id) || action.id.includes(".."))
      return undefined;
    return [request.data.method, action.id] as const;
  }
  const id = action.id && ![".", ".."].includes(action.id) ? encodeURIComponent(action.id) : "";
  switch (action.action) {
    case "delegate":
      return ["POST", "/local/delegation"] as const;
    case "agent_selection":
      return ["PUT", "/local/agents"] as const;
    case "history":
      return id ? (["GET", `/local/sessions/${id}`] as const) : undefined;
    case "publish":
      return id ? (["POST", `/local/sessions/${id}/publish`] as const) : undefined;
    case "move":
      return ["PUT", "/canvas/positions"] as const;
    case "domain":
      return id ? (["PUT", `/sessions/${id}/domain`] as const) : undefined;
    case "local_domain":
      return id ? (["PUT", `/local/sessions/${id}/domain`] as const) : undefined;
    case "remove_session":
      return id ? (["DELETE", `/sessions/${id}`] as const) : undefined;
    case "add_note":
      return ["POST", "/notes"] as const;
    case "edit_note":
      return id ? (["PATCH", `/notes/${id}`] as const) : undefined;
    case "remove_note":
      return id ? (["DELETE", `/notes/${id}`] as const) : undefined;
    case "blob_read":
      return BlobId.safeParse(action.id).success ? (["GET", `/blobs/${id}`] as const) : undefined;
    case "blob_upload":
      return ["POST", "/blobs"] as const;
    case "draft":
      return ["POST", "/handoffs/draft"] as const;
    case "send":
      return ["POST", "/handoffs"] as const;
    case "review":
      return id ? (["GET", `/handoffs/${id}`] as const) : undefined;
    case "accept":
    case "decline":
      return id ? (["POST", `/handoffs/${id}/${action.action}`] as const) : undefined;
  }
}

export function registerMcpAppRoutes(app: BatonApp, hub: Hub, options: ServerOptions): void {
  if (options.access?.kind === "team") {
    app.get("/mcp-app/team-state", async (req, reply) => {
      const cursor = Cursor.safeParse(req.query);
      if (!cursor.success) return reply.code(400).send({ error: "Invalid Baton cursor." });
      return hubState(hub, options, cursor.data);
    });
    return;
  }
  const catalog = options.localSessions;
  if (!catalog) return;
  const team = options.mcpTeam;
  registerPersonalNotes(app, catalog);
  app.get("/mcp-app/state", async (req, reply) => {
    if (!isDirectLoopback(req) || req.headers["x-baton-mcp-app"] !== "1")
      return reply.code(404).send();
    const cursor = Cursor.safeParse(req.query);
    if (!cursor.success) return reply.code(400).send({ error: "Invalid Baton cursor." });
    let shared: ReturnType<typeof hubState>;
    let teamError: string | undefined;
    if (team) {
      const query = new URLSearchParams({ after: String(cursor.data.after) });
      if (cursor.data.epoch) query.set("epoch", cursor.data.epoch);
      try {
        const response = await team.request(`/mcp-app/team-state?${query}`);
        if (!response.ok) throw new Error(`Team server returned HTTP ${response.status}`);
        shared = (await response.json()) as typeof shared;
      } catch {
        teamError =
          "Baton could not reach the team hub. Check the daemon connection and team hub version.";
        shared = {
          epoch: "",
          firstSeq: 0,
          lastSeq: 0,
          events: [],
          sessions: [],
          positions: {},
          notes: [],
          handoffs: [],
          teammates: [],
        };
      }
    } else {
      shared = hubState(hub, options, cursor.data);
    }
    return reply.header("cache-control", "no-store").send({
      ...shared,
      teamError,
      localSessions: catalog.list(),
      delegation: { runs: catalog.conversations.list() },
      agentCatalog: catalog.agentPreferences.catalog(),
      personalNotes: catalog.notes.all(),
      me: team ? { local: false, pairing: null } : { local: true, pairing: null },
      ...(team ? { daemonName: team.name } : {}),
    });
  });

  app.post(
    "/mcp-app/action",
    { bodyLimit: Math.ceil(NOTE_FILE_MAX_BYTES / 3) * 4 + 4096 },
    async (req, reply) => {
      if (!isDirectLoopback(req) || req.headers["x-baton-mcp-app"] !== "1")
        return reply.code(404).send();
      const input = Action.safeParse(req.body);
      if (!input.success) return reply.code(400).send({ error: "Invalid Baton action." });
      const command = input.data;
      const target = route(command);
      if (!target) return reply.code(400).send({ error: "This Baton action needs an ID." });
      const [method, targetUrl] = target;
      if (command.personal && !/^\/notes(?:\/|$)/.test(targetUrl)) {
        return reply.code(400).send({ error: "Invalid personal note action." });
      }
      const url = command.personal ? `/local${targetUrl}` : targetUrl;
      const inner =
        command.action === "local" ? LocalRequest.parse(command.body ?? {}).body : command.body;
      let body: string | Uint8Array<ArrayBuffer> | undefined =
        inner == null ? undefined : JSON.stringify(inner);
      let contentType = "application/json";
      if (command.action === "blob_upload") {
        const encoded = z.base64().safeParse(command.body);
        if (!encoded.success) return reply.code(400).send({ error: "Invalid note file." });
        body = Uint8Array.from(Buffer.from(encoded.data, "base64"));
        if (body.byteLength > NOTE_FILE_MAX_BYTES)
          return reply.code(413).send({ error: "The note file is too large." });
        contentType = "application/octet-stream";
      }
      const headers = {
        accept: "application/json",
        ...(body !== undefined ? { "content-type": contentType } : {}),
      };
      if (team && !url.startsWith("/local/")) {
        try {
          const response = await team.request(
            url,
            { method, headers, ...(body !== undefined ? { body } : {}) },
            url.startsWith("/handoffs"),
          );
          if (command.action === "blob_read" && response.ok) {
            return reply.send({
              bytes: Buffer.from(await response.arrayBuffer()).toString("base64"),
            });
          }
          return reply
            .code(response.status)
            .type("application/json")
            .send(await response.text());
        } catch {
          return reply
            .code(502)
            .send({ error: "Baton could not complete the request with the team hub." });
        }
      }
      const payload = body instanceof Uint8Array ? Buffer.from(body.buffer) : body;
      const response = await app.inject({
        method,
        url,
        headers,
        ...(payload !== undefined ? { payload } : {}),
      });
      if (command.action === "blob_read" && response.statusCode === 200) {
        return reply.send({ bytes: response.rawPayload.toString("base64") });
      }
      return reply.code(response.statusCode).type("application/json").send(response.payload);
    },
  );
}

function registerPersonalNotes(app: BatonApp, catalog: LocalSessions): void {
  const notes = catalog.notes;
  app.get("/local/notes", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    return reply.header("cache-control", "no-store").send({ notes: notes.all() });
  });
  app.post("/local/notes", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const input = NoteCreate.safeParse(req.body);
    if (
      !input.success ||
      (input.data.sessionId && !catalog.list().some((s) => s.sessionId === input.data.sessionId))
    ) {
      return reply.code(400).send({ error: "Invalid personal sticky note." });
    }
    const note = notes.create(input.data);
    return note
      ? reply.code(201).send({ note })
      : reply.code(409).send({ error: "Too many sticky notes." });
  });
  app.patch<{ Params: { id: string } }>("/local/notes/:id", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const input = NotePatch.safeParse(req.body);
    if (!input.success || input.data.files !== undefined)
      return reply.code(400).send({ error: "Invalid personal note edit." });
    const result = notes.update(req.params.id, input.data);
    return result
      ? reply.send({ note: result.note })
      : reply.code(404).send({ error: "No such note." });
  });
  app.delete<{ Params: { id: string } }>("/local/notes/:id", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    return notes.remove(req.params.id)
      ? reply.code(204).send()
      : reply.code(404).send({ error: "No such note." });
  });
}

export function localHistory(catalog: LocalSessions, id: string) {
  const events = catalog.history(id);
  if (!id.startsWith("santaro:") && !id.startsWith("santaro-orchestrator:")) {
    return { history: [], output: events.slice(-400) };
  }
  // Status rows for the header; every event (prompt, replies, tools, status) for the feed,
  // the same shape Team Sessions renders.
  const history = events.filter(
    (event) => event.meta?.santaroKind === "task" || event.meta?.santaroKind === "attempt",
  );
  return { history, output: events.slice(-400) };
}
