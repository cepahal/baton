import {
  AgentCatalog,
  CanvasPositions,
  EventsResponse,
  Handoff,
  MeResponse,
  Note,
  PROTOCOL_VERSION,
  SantaroUsage,
  SessionInfo,
  safeFileName,
} from "@baton/core";
import type { App as McpApp } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";
import type { SocketFactory } from "./connection.js";

const mcpAppBuild = import.meta.env.MODE === "mcp-app";
export const embedded = typeof window !== "undefined" && (window.parent !== window || mcpAppBuild);

const Snapshot = EventsResponse.extend({
  sessions: z.array(SessionInfo),
  localSessions: z.array(SessionInfo),
  delegation: z
    .object({
      runs: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          agent: z.string().optional(),
          model: z.string(),
          effort: z.string(),
          state: z.enum(["running", "ready", "waiting", "failed"]),
        }),
      ),
    })
    .optional(),
  agentCatalog: AgentCatalog.optional(),
  positions: CanvasPositions,
  notes: z.array(Note),
  personalNotes: z.array(Note),
  handoffs: z.array(
    Handoff.pick({
      id: true,
      kind: true,
      status: true,
      sender: true,
      from: true,
      to: true,
      createdAt: true,
      updatedAt: true,
    }),
  ),
  teammates: z.array(z.string()),
  me: MeResponse,
  daemonName: z.string().optional(),
  teamError: z.string().optional(),
  usage: SantaroUsage,
});
const Envelope = z.object({ status: z.number().int().min(200).max(599), body: z.unknown() });
type Snapshot = z.infer<typeof Snapshot>;

let connection: Promise<McpApp> | undefined;
let launcher: Snapshot | undefined;
let stopped = false;
let snapshot: Snapshot | undefined;
let displayMode: "inline" | "fullscreen" = "inline";
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export const subscribeMcp = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const mcpSnapshot = () => snapshot;
export const mcpDisplayMode = () => displayMode;
export const mcpNarrow = () => embedded && window.innerWidth <= 560;
export const subscribeMcpWidth = (listener: () => void) => {
  if (!embedded) return () => {};
  window.addEventListener("resize", listener);
  return () => window.removeEventListener("resize", listener);
};

async function initialize(): Promise<McpApp> {
  const { App, PostMessageTransport } = await import(
    "@modelcontextprotocol/ext-apps/app-with-deps"
  );
  const app = new App(
    { name: "Baton", version: "1.0.1" },
    {
      availableDisplayModes: ["inline", "fullscreen"],
    },
  );
  app.ontoolresult = (result) => {
    const initial = Envelope.safeParse(result._meta?.batonSnapshot);
    const parsed = Snapshot.safeParse(initial.success && initial.data.body);
    if (!snapshot && parsed.success) launcher = parsed.data;
  };
  app.onhostcontextchanged = ({ displayMode: mode }) => {
    if (mode === "inline" || mode === "fullscreen") {
      displayMode = mode;
      notify();
    }
  };
  app.onteardown = async () => {
    stopped = true;
    return {};
  };
  try {
    await app.connect(new PostMessageTransport(window.parent, window.parent), { timeout: 10_000 });
    if (app.getHostContext()?.displayMode === "fullscreen") {
      displayMode = "fullscreen";
      notify();
    }
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

function connect(): Promise<McpApp> {
  if (stopped) return Promise.reject(new Error("The Baton panel is closed."));
  connection ??= initialize().catch((error: unknown) => {
    connection = undefined;
    throw error;
  });
  return connection;
}

export async function expandBaton(requested: "inline" | "fullscreen") {
  const app = await connect();
  const result = await app.requestDisplayMode({ mode: requested });
  if (result?.mode !== requested) throw new Error("Claude could not change the panel size.");
  displayMode = requested;
  notify();
}

export async function downloadMcpNoteFile(id: string, name: string): Promise<void> {
  const app = await connect();
  if (!app.getHostCapabilities()?.downloadFile) {
    throw new Error("Downloads are unavailable in this view.");
  }
  const response = await tool("baton_add_note", { action: "blob_read", id });
  if (response.status !== 200) throw new Error("Couldn't load this file.");
  const { bytes } = z.object({ bytes: z.string() }).parse(response.body);
  const result = await app.downloadFile(
    {
      contents: [
        {
          type: "resource",
          resource: { uri: `file:///${safeFileName(name)}`, blob: bytes },
        },
      ],
    },
    { timeout: 600_000 },
  );
  if (result.isError) throw new Error("The download didn't finish.");
}

async function tool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const app = await connect();
  signal?.throwIfAborted();
  const result = await app.callServerTool(
    { name, arguments: args },
    {
      timeout: name === "baton_handoff_action" ? 95_000 : 20_000,
      ...(signal ? { signal } : {}),
    },
  );
  if (result?.isError) {
    const first = result.content?.[0];
    throw new Error(first?.type === "text" ? first.text : "Baton request failed.");
  }
  return Envelope.parse(result?.structuredContent);
}

export const createMcpSocket: SocketFactory = (url, handlers) => {
  const query = new URL(url, "https://baton.invalid").searchParams;
  let after = Number(query.get("lastSeq") ?? 0);
  let epoch = query.get("epoch") ?? undefined;
  let previous = snapshot;
  let timer: ReturnType<typeof setTimeout>;
  let closed = false;
  let opened = false;
  const abort = new AbortController();
  const send = (message: object) => handlers.onMessage(JSON.stringify(message));

  function apply(next: Snapshot) {
    if (!opened) {
      opened = true;
      handlers.onOpen();
    }
    if (next.teamError) {
      snapshot = previous
        ? {
            ...previous,
            localSessions: next.localSessions,
            personalNotes: next.personalNotes,
            usage: next.usage,
            daemonName: next.daemonName,
            teamError: next.teamError,
          }
        : next;
      notify();
      return;
    }
    const reset = epoch !== next.epoch || after > next.lastSeq;
    if (reset) {
      epoch = next.epoch;
      after = 0;
      send({ type: "hello", protocol: PROTOCOL_VERSION, epoch, seq: next.lastSeq, session: "all" });
    }
    if (after > 0 && after + 1 < next.firstSeq) {
      send({ type: "gap", fromSeq: after + 1, toSeq: next.firstSeq - 1 });
    }
    for (const entry of next.events) {
      send(entry);
      after = entry.seq;
    }
    // The log can contain holes after a session is removed.
    if (!next.events.length) after = next.lastSeq;
    const ids = new Set(next.sessions.map((session) => session.sessionId));
    for (const session of previous?.sessions ?? []) {
      if (!ids.has(session.sessionId))
        send({ type: "session_removed", sessionId: session.sessionId });
    }
    if (JSON.stringify(previous?.positions) !== JSON.stringify(next.positions)) {
      send({ type: "canvas", snapshot: true, positions: next.positions });
    }
    if (JSON.stringify(previous?.notes) !== JSON.stringify(next.notes)) {
      send({ type: "notes", snapshot: true, notes: next.notes });
    }
    previous = next;
    snapshot = next;
    notify();
  }

  const poll = async () => {
    try {
      await connect();
      if (closed || stopped) return;
      if (!snapshot && launcher) {
        apply(launcher);
        launcher = undefined;
      }
      const envelope = await tool("baton_sync_state", { epoch, after }, abort.signal);
      if (closed || stopped) return;
      if (envelope.status !== 200) {
        const error = z.object({ error: z.string() }).safeParse(envelope.body);
        throw new Error(error.success ? error.data.error : `Baton HTTP ${envelope.status}`);
      }
      const next = Snapshot.parse(envelope.body);
      apply(next);
      const delay = document.hidden ? 5_000 : !next.teamError && after < next.lastSeq ? 100 : 1_500;
      timer = setTimeout(poll, delay);
    } catch (error) {
      if (closed || stopped) return;
      send({
        type: "error",
        message: error instanceof Error ? error.message : "Baton is offline.",
      });
      handlers.onClose();
    }
  };
  timer = setTimeout(poll, 0);
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      abort.abort();
    },
  };
};

function response(status: number, body?: unknown) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Keep each existing browser call as-is and translate only the iframe's known operations. */
export async function batonFetch(path: string, init?: RequestInit): Promise<Response> {
  if (!embedded) return fetch(path, init);
  const method = init?.method ?? "GET";
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  if (method === "GET") {
    switch (path) {
      case "/sessions":
        return response(200, { sessions: snapshot?.sessions ?? [] });
      case "/local/sessions":
        return response(200, { sessions: snapshot?.localSessions ?? [] });
      case "/local/notes":
        return response(200, { notes: snapshot?.personalNotes ?? [] });
      case "/local/santaro/usage":
        return snapshot ? response(200, snapshot.usage) : response(503);
      case "/local/agents":
        return snapshot?.agentCatalog
          ? response(200, snapshot.agentCatalog)
          : response(503, { error: "Agent options are still loading." });
      case "/canvas":
        return response(200, { positions: snapshot?.positions ?? {} });
      case "/me":
        return response(200, snapshot?.me ?? { local: false, pairing: null });
      case "/handoffs":
        return response(200, { handoffs: snapshot?.handoffs ?? [] });
      case "/notes":
        return response(200, { notes: snapshot?.notes ?? [] });
    }
  }

  const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const [area, encoded, suffix] = path.split("?")[0]?.slice(1).split("/") ?? [];
  const id = encoded === undefined ? undefined : decodeURIComponent(encoded);
  let result: z.infer<typeof Envelope>;
  if (/^\/local\/(?:graph|remote|vault|santaro\/claims)(?:[/?]|$)/.test(path)) {
    result = await tool(
      "baton_sync_state",
      { action: "local", id: path, body: { method, ...(body !== undefined ? { body } : {}) } },
      signal,
    );
  } else if (path === "/local/delegation" && method === "POST") {
    result = await tool("baton_sync_state", { action: "delegate", body }, signal);
  } else if (path === "/local/agents" && method === "PUT") {
    result = await tool("baton_sync_state", { action: "agent_selection", body }, signal);
  } else if (area === "local" && encoded === "sessions" && suffix !== undefined) {
    const session = decodeURIComponent(suffix);
    result =
      method === "POST"
        ? await tool(
            "baton_publish_session",
            { id: session, ...z.object({ x: z.number(), y: z.number() }).parse(body) },
            signal,
          )
        : method === "PUT"
          ? await tool("baton_sync_state", { action: "local_domain", id: session, body }, signal)
          : await tool("baton_sync_state", { action: "history", id: session }, signal);
  } else if (area === "notes" || (area === "local" && encoded === "notes")) {
    const action =
      method === "POST" ? "add_note" : method === "PATCH" ? "edit_note" : "remove_note";
    result = await tool(
      "baton_add_note",
      { action, id: area === "local" ? suffix : id, body, personal: area === "local" },
      signal,
    );
  } else if (area === "blobs") {
    if (method === "POST" && init?.body instanceof Blob) {
      const bytes = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
        reader.readAsDataURL(init.body as Blob);
      });
      result = await tool("baton_add_note", { action: "blob_upload", body: bytes }, signal);
    } else {
      result = await tool("baton_add_note", { action: "blob_read", id }, signal);
      if (result.status === 200) {
        const { bytes } = z.object({ bytes: z.string() }).parse(result.body);
        return new Response(Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0)));
      }
    }
  } else if (area === "handoffs") {
    const action = suffix ?? (id === "draft" ? "draft" : method === "GET" ? "review" : "send");
    result = await tool("baton_handoff_action", { action, id, body }, signal);
  } else if (area === "canvas" || area === "sessions") {
    const action = area === "canvas" ? "move" : method === "PUT" ? "domain" : "remove_session";
    result = await tool("baton_sync_state", { action, id, body }, signal);
  } else {
    throw new Error("This operation is unavailable in the Baton panel.");
  }
  return response(result.status, result.body);
}
