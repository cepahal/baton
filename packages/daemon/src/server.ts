import {
  BATON_VERSION,
  CanvasMoveBody,
  CanvasPoint,
  type CanvasResponse,
  DomainOverrideBody,
  EventsQuery,
  type EventsResponse,
  INGEST_PROTOCOL_VERSION,
  IngestClientMessage,
  IngestQuery,
  type IngestServerMessage,
  type SessionsResponse,
  SubscribeQuery,
  type WhoamiResponse,
} from "@baton/core";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  LogController,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault,
} from "fastify";
import type { Logger } from "pino";
import { z } from "zod";
import {
  bearerToken,
  isAuthorized,
  isDirectLoopback,
  isLocalRequest,
  isSameOrigin,
  secretsMatch,
  sessionCookieHeader,
} from "./auth.js";
import { registerDelegation } from "./delegation.js";
import { graphAgents } from "./graph-agents.js";
import type { HandoffRoute, IngestRoute } from "./handoff-route.js";
import { registerHandoffRoutes, wantsPage } from "./handoff-routes.js";
import type { Asker, HandoffService } from "./handoff-service.js";
import type { Hub } from "./hub.js";
import type { LocalSessions } from "./local-sessions.js";
import { LOGIN_PAGE } from "./login-page.js";
import { localHistory, type McpTeam, registerMcpAppRoutes } from "./mcp-app.js";
import { type NoteRouteOptions, registerNoteRoutes } from "./note-routes.js";
import { pairingOf, registerLocalMe, registerPairingRoutes } from "./pairing-routes.js";
import type { PairingStore } from "./pairing-store.js";
import { buildProjectGraph, graphProjects, isGraphProject } from "./project-graph.js";
import type { RemoteCompute } from "./remote-compute.js";
import { registerReportRoute } from "./report-page.js";
import { registerRevealRoute } from "./reveal-path.js";
import { readSantaroClaims, readSantaroUsage } from "./santaro.js";
import type { SharedComputeHost } from "./shared-compute-host.js";

/** Close code for a request the server refuses (RFC 6455 "policy violation"). */
const CLOSE_POLICY = 1008;
const MAX_CLIENT_MESSAGE_BYTES = 64 * 1024;
/** Largest `/ingest` message (one batch of events) a team server accepts. */

const GraphQuery = z.object({ root: z.string().min(1).max(4096) });

export const MAX_INGEST_MESSAGE_BYTES = 16 * 1024 * 1024;
/** A daemon connection that misses a ping for this long is closed. */
const INGEST_PING_MS = 15_000;

/**
 * Who may connect. `local` (`baton start`): this machine only, no auth.
 * `team` (`baton serve`): anyone with the team token, which daemons send as a
 * bearer token and browsers exchange for a cookie at `/login`.
 */
export type Access = { kind: "local" } | { kind: "team"; token: string };

export type ServerOptions = {
  /** Directory of the built viewer, served at `/`. Without it `/` explains how to build it. */
  webDir?: string;
  localSessions?: LocalSessions;
  remoteCompute?: RemoteCompute;
  /** Shared compute switched on/off from the app; takes the place of `remoteCompute`. */
  sharedCompute?: SharedComputeHost;
  mcpTeam?: McpTeam;
  /** Default `local`. */
  access?: Access;
  /** Drafting, storing and routing handoffs (`/handoffs`). */
  handoffs?: HandoffService;
  /** Team server: where `/ingest` connections register so handoffs reach their daemon. */
  ingestRoute?: IngestRoute;
  /** Team server: which browsers are paired with which machines (`/pair`, `/me`). */
  pairings?: PairingStore;
  /** Sticky notes' files (`/notes`, `/blobs`). Without it there are no notes routes. */
  notes?: Omit<NoteRouteOptions, "hub">;
  /** The "Report issue" page (`/report`). Never on a team server: logs stay on their machine. */
  report?: Parameters<typeof registerReportRoute>[1];
};

export type { HandoffRoute };

/** Paths a team server answers without a token. */
const PUBLIC_PATHS = new Set(["/login", "/health"]);
/** Paths that answer with data (401 when unauthorized) rather than pages (redirect to login). */
const API_PATHS = new Set([
  "/sessions",
  "/events",
  "/ws",
  "/ingest",
  "/handoffs",
  "/canvas",
  "/notes",
  "/whoami",
  "/me",
]);
/** Prefixes whose subpaths also answer with data. */
const API_PREFIXES = [
  "/notes/",
  "/blobs/",
  "/handoffs/",
  "/canvas/",
  "/sessions/",
  "/local/",
  "/mcp-app/",
];

function isApiPath(pathname: string): boolean {
  return API_PATHS.has(pathname) || API_PREFIXES.some((p) => pathname.startsWith(p));
}

const LoginBody = z.object({ token: z.string().min(1).max(1024) });

/**
 * The viewer renders teammates' text (notes, replies), so its page may only
 * run its own script, load images from itself, and talk to its own hub.
 * Inline styles are allowed: React Flow positions nodes with them.
 */
export const VIEWER_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const NO_VIEWER =
  "Baton is running, but the viewer isn't built. Run `pnpm build`, then restart `baton start`.\n";

export async function createServer(hub: Hub, logger: Logger, options: ServerOptions = {}) {
  const app = Fastify({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }),
  });

  const access = options.access ?? { kind: "local" };
  const team = access.kind === "team" ? access : undefined;

  // Registered before the access checks: the plugin's own onRequest hook must see
  // upgrade requests first, or a refused upgrade leaves its socket open.
  await app.register(websocket, {
    options: { maxPayload: team ? MAX_INGEST_MESSAGE_BYTES : MAX_CLIENT_MESSAGE_BYTES },
  });

  if (team) {
    app.addHook("onRequest", async (req, reply) => {
      const url = new URL(req.url, "http://baton.invalid");
      if (!isSameOrigin(req.headers)) {
        logger.warn(
          { host: req.headers.host, origin: req.headers.origin },
          "refused cross-origin request",
        );
        return reply.code(403).send({ error: "cross-origin requests are not allowed" });
      }
      if (PUBLIC_PATHS.has(url.pathname)) return;
      // `/?token=…` signs a browser in, so a link can be shared.
      const linkToken = url.searchParams.get("token");
      if (req.method === "GET" && url.pathname === "/" && linkToken !== null) {
        if (!secretsMatch(linkToken, team.token)) return reply.redirect("/login");
        return reply.header("set-cookie", sessionCookieHeader(team.token)).redirect("/");
      }
      const daemonOnly = url.pathname === "/ingest";
      const authorized =
        isAuthorized(req.headers, team.token) &&
        (!daemonOnly || bearerToken(req.headers.authorization) !== undefined);
      if (authorized) return;
      const page = !isApiPath(url.pathname) || wantsPage(req);
      if (req.method === "GET" && page && !req.headers.upgrade) {
        // Back to this page after logging in (the browser keeps a `#fragment` across redirects).
        const next = url.pathname === "/" ? "" : `?next=${encodeURIComponent(url.pathname)}`;
        return reply.redirect(`/login${next}`);
      }
      return reply.code(401).send({ error: "missing or wrong team token" });
    });

    app.get("/login", async (_req, reply) => reply.type("text/html").send(LOGIN_PAGE));
    app.post("/login", async (req, reply) => {
      const body = LoginBody.safeParse(req.body);
      if (!body.success || !secretsMatch(body.data.token, team.token)) {
        return reply.code(401).send({ error: "wrong token" });
      }
      return reply.header("set-cookie", sessionCookieHeader(team.token)).send({ ok: true });
    });

    // For `baton doctor`: proves the token works and reports the server's version and clock.
    app.get(
      "/whoami",
      async (): Promise<WhoamiResponse> => ({
        ok: true,
        app: BATON_VERSION,
        protocol: INGEST_PROTOCOL_VERSION,
        now: new Date().toISOString(),
      }),
    );

    registerIngest(app, hub, logger, options);
  } else
    app.addHook("onRequest", async (req, reply) => {
      if (!isLocalRequest(req.headers)) {
        logger.warn(
          { host: req.headers.host, origin: req.headers.origin },
          "refused non-local request",
        );
        return reply.code(403).send({ error: "Baton only accepts requests from this machine" });
      }
      // The viewer runs on its own localhost port, so let local origins read responses.
      if (req.headers.origin) reply.header("access-control-allow-origin", req.headers.origin);
    });

  app.get("/ws", { websocket: true }, (socket, req) => {
    const query = SubscribeQuery.safeParse(req.query);
    if (!query.success) {
      socket.send(
        JSON.stringify({ type: "error", message: "invalid query: use ?session=&lastSeq=&epoch=" }),
      );
      socket.close(CLOSE_POLICY, "invalid query");
      return;
    }
    const client = hub.connect(socket, query.data);
    logger.info({ session: query.data.session, lastSeq: query.data.lastSeq }, "viewer connected");
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const text = data.toString();
      if (Buffer.byteLength(text) > MAX_CLIENT_MESSAGE_BYTES) {
        socket.close(CLOSE_POLICY, "message too large");
        return;
      }
      hub.receive(client, text);
    });
    socket.on("close", () => {
      hub.disconnect(client);
      logger.info("viewer disconnected");
    });
  });

  app.get("/sessions", async (): Promise<SessionsResponse> => ({ sessions: hub.sessions() }));

  // Pin a session's domain label by hand; `{ "label": null }` goes back to automatic.
  app.put<{ Params: { sessionId: string } }>("/sessions/:sessionId/domain", async (req, reply) => {
    const body = DomainOverrideBody.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "body must be { label: <domain> | null }" });
    if (!hub.setDomainOverride(req.params.sessionId, body.data.label)) {
      return reply.code(404).send({ error: "unknown session" });
    }
    const session = hub.sessions().find((s) => s.sessionId === req.params.sessionId);
    return session?.domain ?? { label: body.data.label };
  });

  // Anyone on the hub may remove a session for everyone (see docs/what-baton-shares.md).
  app.delete<{ Params: { sessionId: string } }>("/sessions/:sessionId", async (req, reply) => {
    if (!hub.removeSession(req.params.sessionId)) {
      return reply.code(404).send({ error: "unknown session" });
    }
    return reply.code(204).send();
  });

  // The shared canvas: which session cards are on it, and where.
  app.get("/canvas", async (): Promise<CanvasResponse> => ({ positions: hub.canvasPositions() }));
  app.put("/canvas/positions", async (req, reply) => {
    const body = CanvasMoveBody.safeParse(req.body);
    if (!body.success) {
      return reply
        .code(400)
        .send({ error: "body must be { positions: { <key>: { x, y } }, removed?: [<key>] }" });
    }
    hub.moveCanvasNodes(body.data.positions, body.data.removed ?? []);
    return reply.code(204).send();
  });

  const catalog = options.localSessions;
  if (catalog) {
    if (options.sharedCompute) options.sharedCompute.registerLocalRoutes(app);
    else options.remoteCompute?.registerLocalRoutes(app);
    registerDelegation(app, catalog);
    registerRevealRoute(app, catalog);
    app.get("/local/santaro/usage", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const usage = await readSantaroUsage();
      if (!usage) return reply.code(503).send({ error: "Santaro is offline." });
      return reply.header("cache-control", "no-store").send(usage);
    });
    app.get("/local/santaro/claims", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const claims = await readSantaroClaims();
      if (!claims) return reply.code(503).send({ error: "Santaro is offline." });
      return reply.header("cache-control", "no-store").send(claims);
    });
    app.get("/local/graph/projects", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      return reply.header("cache-control", "no-store").send(graphProjects(catalog.list()));
    });
    app.get("/local/graph", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const query = GraphQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: "Pass ?root=<project folder>." });
      const projects = graphProjects(catalog.list());
      const project = projects.projects.find((p) =>
        isGraphProject(query.data.root, { projects: [p] }),
      );
      if (!project) return reply.code(404).send({ error: "Not a known project folder." });
      return reply
        .header("cache-control", "no-store")
        .send(buildProjectGraph(project.root, project.name));
    });
    app.get("/local/graph/agents", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const query = GraphQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: "Pass ?root=<project folder>." });
      const claims = await readSantaroClaims();
      return reply
        .header("cache-control", "no-store")
        .send(graphAgents(query.data.root, catalog.list(), (id) => catalog.history(id), claims));
    });
    app.get("/local/sessions", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      return reply.header("cache-control", "no-store").send({ sessions: catalog.list() });
    });
    app.get<{ Params: { id: string } }>("/local/sessions/:id", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      return reply.header("cache-control", "no-store").send(localHistory(catalog, req.params.id));
    });
    app.put<{ Params: { id: string } }>("/local/sessions/:id/domain", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const input = DomainOverrideBody.safeParse(req.body);
      if (!input.success) return reply.code(400).send({ error: "Invalid session domain." });
      const session = catalog.setDomain(req.params.id, input.data.label);
      return session?.domain ?? reply.code(404).send({ error: "Unknown session." });
    });
    app.post<{ Params: { id: string } }>("/local/sessions/:id/publish", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const point = CanvasPoint.safeParse(req.body);
      if (!point.success) return reply.code(400).send({ error: "invalid canvas position" });
      const id = req.params.id;
      try {
        if (!(await catalog.share(id, point.data)))
          return reply.code(404).send({ error: "unknown session" });
      } catch (error) {
        logger.debug({ error }, "local session publication failed");
        return reply.code(409).send({
          error:
            "Could not publish the session. Check that sharing is enabled and the team server is reachable.",
        });
      }
      hub.moveCanvasNodes({ [`session:${id}`]: point.data });
      return reply.code(204).send();
    });
  }

  app.get("/events", async (req, reply): Promise<EventsResponse | undefined> => {
    const query = EventsQuery.safeParse(req.query);
    if (!query.success) {
      await reply.code(400).send({ error: "invalid query: use ?after=&limit=" });
      return undefined;
    }
    return hub.entries(query.data.after, query.data.limit);
  });

  app.get("/health", async () => ({ ok: true, epoch: hub.epoch, seq: hub.seq }));

  // A browser opening `/handoffs/:id` or `/pair` gets the viewer, which routes on the path.
  const webDir = options.webDir;
  const page =
    webDir === undefined ? undefined : (reply: FastifyReply) => reply.sendFile("index.html");
  const pairings = options.pairings;
  const asker = (req: FastifyRequest): Asker =>
    team
      ? {
          local: false,
          pairing: pairings ? pairingOf(req, pairings) : null,
          hostLocal: catalog !== undefined && isDirectLoopback(req),
        }
      : { local: true };
  if (options.handoffs) {
    registerHandoffRoutes(app, options.handoffs, { asker, ...(page ? { page } : {}) });
  }
  if (team && pairings) {
    const route = options.ingestRoute;
    registerPairingRoutes(app, {
      pairings,
      token: team.token,
      connected: (name, machine) => route?.machineOf(name) === machine,
      ...(page ? { page } : {}),
    });
  } else if (!team) {
    registerLocalMe(app);
  }
  if (options.notes) registerNoteRoutes(app, { hub, ...options.notes });
  registerMcpAppRoutes(app, hub, options);
  if (options.report && !team) registerReportRoute(app, options.report);

  if (options.webDir === undefined) {
    app.get("/", async (_req, reply) => reply.type("text/plain").send(NO_VIEWER));
  } else {
    // Registered last; the routes above are more specific and win.
    await app.register(fastifyStatic, {
      root: options.webDir,
      prefix: "/",
      setHeaders: (res) => {
        res.header("content-security-policy", VIEWER_CSP);
        res.header("x-content-type-options", "nosniff");
        res.header("referrer-policy", "no-referrer");
        res.header("x-frame-options", "DENY");
      },
    });
  }

  return app;
}

type TeamApp = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  Logger
>;

/** `/ingest`: daemons push batches of events; each is acked once the hub holds it. */
function registerIngest(app: TeamApp, hub: Hub, logger: Logger, options: ServerOptions): void {
  app.get("/ingest", { websocket: true }, (socket, req) => {
    const query = IngestQuery.safeParse(req.query);
    if (!query.success) {
      send(socket, { type: "error", message: "invalid query: use ?name=<daemon name>" });
      socket.close(CLOSE_POLICY, "invalid query");
      return;
    }
    const source = query.data.name;
    const log = logger.child({ daemon: source, app: query.data.app });
    const refusal = versionRefusal(query.data.protocol, query.data.app);
    if (refusal) {
      log.warn({ protocol: query.data.protocol }, "refused a daemon on another protocol version");
      send(socket, { type: "error", code: "version", message: refusal });
      socket.close(CLOSE_POLICY, "version mismatch");
      return;
    }
    const machine = query.data.machine;
    if (machine === undefined) {
      send(socket, { type: "error", message: "invalid query: missing machine id" });
      socket.close(CLOSE_POLICY, "invalid query");
      return;
    }
    if (options.ingestRoute && !options.ingestRoute.attach(source, socket, machine)) {
      log.warn("refused a second machine using a connected daemon's name");
      send(socket, {
        type: "error",
        code: "name_taken",
        message: `Another machine is already connected as "${source}". Restart with --name <a name of your own>.`,
      });
      socket.close(CLOSE_POLICY, "name taken");
      return;
    }
    send(socket, { type: "ingest_hello", protocol: INGEST_PROTOCOL_VERSION, app: BATON_VERSION });
    log.info("daemon connected");

    let alive = true;
    const ping = setInterval(() => {
      if (!alive) {
        log.warn("daemon stopped answering pings");
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, INGEST_PING_MS);
    socket.on("pong", () => {
      alive = true;
    });
    options.handoffs?.daemonConnected(source);

    socket.on("message", (data, isBinary) => {
      alive = true;
      const msg = isBinary ? undefined : parseIngest(data.toString());
      if (!msg) {
        send(socket, { type: "error", message: "invalid publish message" });
        socket.close(CLOSE_POLICY, "invalid message");
        return;
      }
      if (msg.type === "handoff_written" || msg.type === "handoff_code") {
        // Answers to the server's requests; the route checks this daemon is the one asked.
        options.ingestRoute?.answer(source, socket, msg);
        return;
      }
      const accepted = hub.accept(msg.events, {
        ...(msg.backlog ? { backlog: true } : {}),
        ...(msg.repos ? { repos: msg.repos } : {}),
        source,
      });
      send(socket, { type: "ack", batch: msg.batch, accepted });
    });
    socket.on("close", () => {
      clearInterval(ping);
      options.ingestRoute?.detach(source, socket);
      log.info("daemon disconnected");
    });
  });
}

/**
 * Why a daemon speaking `protocol` can't use this server, or undefined if it
 * can. Daemons from before versioning send no protocol and are told to update.
 */
export function versionRefusal(
  protocol: number | undefined,
  app: string | undefined,
): string | undefined {
  if (protocol === INGEST_PROTOCOL_VERSION) return undefined;
  const theirs = app ? `Baton ${app}` : "an older Baton";
  if (protocol === undefined || protocol < INGEST_PROTOCOL_VERSION) {
    return `This daemon runs ${theirs}, which is too old for this team server (Baton ${BATON_VERSION}). Please update Baton (see "Updating" in the README) and start it again.`;
  }
  return `The team server runs Baton ${BATON_VERSION}, which is older than this daemon (${theirs}). Ask whoever runs the team server to update it.`;
}

function parseIngest(text: string): IngestClientMessage | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const msg = IngestClientMessage.safeParse(json);
  return msg.success ? msg.data : undefined;
}

function send(socket: { send(data: string): void }, msg: IngestServerMessage): void {
  socket.send(JSON.stringify(msg));
}
