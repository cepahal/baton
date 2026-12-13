import { createServer as createTcpServer } from "node:net";
import type { Logger } from "pino";
import { startBackups } from "./backup.js";
import { BlobStore } from "./blob-store.js";
import { CanvasStore } from "./canvas-store.js";
import { codeReply } from "./code-bundle.js";
import { DEFAULT_RECENT, HOST, type ServeConfig } from "./config.js";
import { viewerDir } from "./daemon.js";
import { MemoryEventLog } from "./event-log.js";
import { inboxOptions } from "./handoff-kit.js";
import { type HandoffRoute, IngestRoute, localRoute } from "./handoff-route.js";
import { HandoffService } from "./handoff-service.js";
import { HandoffStore } from "./handoff-store.js";
import { Hub } from "./hub.js";
import { Inbox } from "./inbox.js";
import { LocalSessions } from "./local-sessions.js";
import { modelsFor } from "./models.js";
import { NoteStore } from "./note-store.js";
import { PairingStore } from "./pairing-store.js";
import { RemovedSessions } from "./removed-sessions.js";
import { RepoResolver } from "./repo-info.js";
import { RepoTaggingSink } from "./repo-sink.js";
import { createServer } from "./server.js";
import { logSources } from "./sources.js";
import { StateStore } from "./state-store.js";
import { TranscriptWatcher } from "./watcher.js";

export type TeamServer = {
  hub: Hub;
  server: Awaited<ReturnType<typeof createServer>>;
  /** `http://<host>:<port>` as bound. */
  url: string;
  port: number;
  close(): Promise<void>;
};

/**
 * The team hub receives remote daemons over `/ingest`. On the host, a separate
 * catalog follows local sessions until a loopback viewer publishes one.
 */
export async function startTeamServer(
  config: ServeConfig,
  logger: Logger,
  options: {
    canvasFile?: string;
    localSessionsFile?: string;
    handoffsFile?: string;
    /** Which browsers are paired with which machines. */
    pairingsFile?: string;
    notesFile?: string;
    blobsDir?: string;
    /** Sessions removed from the canvas, so their daemons' resends are dropped. */
    removedFile?: string;
    /** Where nightly snapshots go. Without it, no backups. */
    backupDir?: string;
  } = {},
): Promise<TeamServer> {
  const hubLogger = logger.child({ component: "hub" });
  const log = new MemoryEventLog({
    maxBytes: config.bufferMb * 1024 * 1024,
    maxEvents: config.bufferSize,
    onEvict: (info) =>
      hubLogger.warn(
        { ...info, bufferMb: config.bufferMb },
        "event buffer full; dropping the oldest events (raise --buffer-mb to keep more)",
      ),
  });
  const { tieBreaker, summarize } = modelsFor(config, hubLogger);
  const canvas = new CanvasStore({
    ...(options.canvasFile === undefined ? {} : { file: options.canvasFile }),
    logger: hubLogger,
  });
  await canvas.load();
  const notes = new NoteStore({
    ...(options.notesFile === undefined ? {} : { file: options.notesFile }),
    logger: hubLogger,
  });
  await notes.load();
  const blobs = new BlobStore({
    ...(options.blobsDir === undefined ? {} : { dir: options.blobsDir }),
    logger: hubLogger,
  });
  const removed = new RemovedSessions({
    ...(options.removedFile === undefined ? {} : { file: options.removedFile }),
    logger: hubLogger,
  });
  await removed.load();
  const hub = new Hub({
    notes,
    removed,
    log,
    activeWindowMs: config.activeMinutes * 60_000,
    logger: hubLogger,
    canvas,
    ...(tieBreaker ? { tieBreaker } : {}),
  });
  const handoffLogger = logger.child({ component: "handoffs" });
  const store = new HandoffStore({
    ...(options.handoffsFile === undefined ? {} : { file: options.handoffsFile }),
    logger: handoffLogger,
  });
  await store.load();
  const pairings = new PairingStore({
    ...(options.pairingsFile === undefined ? {} : { file: options.pairingsFile }),
    logger: handoffLogger,
  });
  await pairings.load();
  const ingestRoute = new IngestRoute();
  const catalog = options.localSessionsFile
    ? new LocalSessions(
        hubLogger,
        new RepoTaggingSink(hub, new RepoResolver()),
        options.localSessionsFile,
      )
    : undefined;
  let port = config.port;
  const sessionDir = (id: string) => hub.session(id)?.projectPath || undefined;
  const inbox = new Inbox({
    ...inboxOptions(handoffLogger, {}),
    origin: () => `http://127.0.0.1:${port}`,
    sessionDir,
    fetchBlob: (sha256) => blobs.read(sha256),
  });
  const local = localRoute(inbox, (id) => codeReply(sessionDir(id)));
  const route: HandoffRoute = catalog
    ? {
        offer: (daemon, message) =>
          (daemon === undefined ? local : ingestRoute).offer(daemon, message),
        write: (daemon, id, folder) =>
          (daemon === undefined ? local : ingestRoute).write(daemon, id, folder),
        code: (daemon, id) => (daemon === undefined ? local : ingestRoute).code(daemon, id),
        machineOf: (daemon) => ingestRoute.machineOf(daemon),
      }
    : ingestRoute;
  const handoffs = new HandoffService({
    hub,
    store,
    route,
    logger: handoffLogger,
    summarize,
    blobs,
  });
  const serverLogger = logger.child({ component: "server" });
  const webDir = await viewerDir(config.webDir, serverLogger);
  const server = await createServer(hub, serverLogger, {
    ...(webDir === undefined ? {} : { webDir }),
    ...(catalog ? { localSessions: catalog } : {}),
    access: { kind: "team", token: config.token },
    handoffs,
    ingestRoute,
    pairings,
    notes: { blobs, blobsInUse: () => handoffs.attachmentsInUse() },
  });
  await server.listen({ host: config.host, port: config.port });
  const address = server.server.address();
  port = typeof address === "object" && address ? address.port : config.port;
  // A tailnet-only bind still needs a loopback entry point for the host viewer.
  const loopback =
    catalog && ![HOST, "localhost", "0.0.0.0", "::"].includes(config.host)
      ? createTcpServer((socket) => server.server.emit("connection", socket))
      : undefined;
  if (loopback) {
    await new Promise<void>((resolve) => {
      loopback.once("error", (error) => {
        logger.warn({ error }, "could not also bind the team viewer on loopback");
        resolve();
      });
      loopback.listen(port, HOST, resolve);
    });
  }
  let watcher: TranscriptWatcher | undefined;
  if (catalog) {
    // Start with empty offsets to rebuild the in-memory catalog on every restart.
    const state = StateStore.memory(hubLogger);
    watcher = new TranscriptWatcher({
      watchMissingRoots: true,
      sources: logSources(),
      sink: new RepoTaggingSink(catalog, new RepoResolver()),
      state,
      logger: hubLogger,
      recentPerAgent: DEFAULT_RECENT,
      activeWindowMs: config.activeMinutes * 60_000,
      backlogPerSession: Number.POSITIVE_INFINITY,
    });
    try {
      await catalog.start(hubLogger);
      await watcher.start();
      handoffs.daemonConnected(undefined);
    } catch (error) {
      await watcher.close();
      await catalog.close();
      loopback?.close();
      await server.close();
      throw error;
    }
  }
  const files = [
    options.canvasFile,
    options.handoffsFile,
    options.notesFile,
    options.removedFile,
    options.pairingsFile,
  ];
  const backups =
    options.backupDir === undefined || options.blobsDir === undefined
      ? undefined
      : startBackups({
          files: files.filter((f): f is string => f !== undefined),
          blobsDir: options.blobsDir,
          backupDir: options.backupDir,
          logger: logger.child({ component: "backup" }),
          flush: async () => {
            await canvas.flush();
            await notes.flush();
            await store.flush();
            await removed.flush();
            await pairings.flush();
          },
        });
  const host = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;
  return {
    hub,
    server,
    url: `http://${host}:${port}`,
    port,
    close: async () => {
      await watcher?.close();
      await catalog?.close();
      backups?.stop();
      await backups?.ready;
      loopback?.close();
      await server.close();
      await canvas.flush();
      await notes.flush();
      await store.flush();
      await removed.flush();
      await pairings.flush();
    },
  };
}
