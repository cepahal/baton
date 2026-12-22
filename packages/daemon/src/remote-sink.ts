import {
  BATON_VERSION,
  type BatonEvent,
  type HandoffCodeMessage,
  type HandoffCodeRequestMessage,
  type HandoffOfferMessage,
  type HandoffWriteMessage,
  type HandoffWrittenMessage,
  INGEST_PROTOCOL_VERSION,
  IngestServerMessage,
  type PublishMessage,
  type RepoInfo,
} from "@baton/core";
import type { Logger } from "pino";
import WebSocket from "ws";
import type { DiskQueue } from "./disk-queue.js";
import { newMachineId } from "./machine-id.js";
import type { EventSink, PublishOptions } from "./sink.js";

export type RemoteSinkOptions = {
  server: string;
  token: string;
  name: string;
  queue: DiskQueue;
  logger: Logger;
  batchEvents?: number;
  batchBytes?: number;
  minRetryMs?: number;
  maxRetryMs?: number;
  pingMs?: number;
  ackTimeoutMs?: number;
  onHandoff?: (
    message: HandoffOfferMessage | HandoffWriteMessage | HandoffCodeRequestMessage,
  ) => void;
  onConnected?: () => void;
  machine?: string;
  nameTakenGraceMs?: number;
  onRefused?: (message: string) => void;
};

export type HandoffControl = HandoffWrittenMessage | HandoffCodeMessage;

type InFlight = { batch: number; count: number; timer: NodeJS.Timeout };

export function ingestUrl(server: string, name: string, machine: string = newMachineId()): string {
  const url = new URL(server);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ingest`;
  url.search = new URLSearchParams({
    name,
    protocol: String(INGEST_PROTOCOL_VERSION),
    app: BATON_VERSION,
    machine,
  }).toString();
  return url.toString();
}

export class RemoteSink implements EventSink {
  readonly #url: string;
  readonly #log: Logger;
  #socket: WebSocket | undefined;
  #open = false;
  #inFlight: InFlight | undefined;
  #nextBatch = 0;
  readonly #repos = new Map<string, RepoInfo>();
  #retryMs: number;
  #retryTimer: NodeJS.Timeout | undefined;
  #pingTimer: NodeJS.Timeout | undefined;
  #alive = false;
  #closed = false;
  #connectedOnce = false;
  #server: { app: string; protocol: number } | undefined;
  #warnedNoHello = false;
  #refused: string | undefined;
  #nameTakenSince: number | undefined;
  #drainWaiters: (() => void)[] = [];
  #control: HandoffControl[] = [];

  constructor(readonly options: RemoteSinkOptions) {
    this.#url = ingestUrl(options.server, options.name, options.machine);
    this.#log = options.logger.child({ server: new URL(this.#url).host, name: options.name });
    this.#retryMs = this.#minRetry;
  }

  get #minRetry(): number {
    return this.options.minRetryMs ?? 250;
  }

  get serverVersion(): { app: string; protocol: number } | undefined {
    return this.#server;
  }

  get refused(): string | undefined {
    return this.#refused;
  }

  get connected(): boolean {
    return this.#open;
  }

  get pending(): number {
    return this.options.queue.size;
  }

  async publish(events: readonly BatonEvent[], options: PublishOptions = {}): Promise<void> {
    const backlog = options.backlog === true;
    for (const [dir, info] of Object.entries(options.repos ?? {})) this.#repos.set(dir, info);
    await this.options.queue.push(events.map((event) => ({ backlog, event })));
    this.#pump();
  }

  sendControl(message: HandoffControl): void {
    this.#control.push(message);
    this.#flushControl();
  }

  #flushControl(): void {
    const socket = this.#socket;
    if (!this.#open || !socket) return;
    for (const message of this.#control.splice(0)) socket.send(JSON.stringify(message));
  }

  start(): void {
    this.#connect();
  }

  drained(): Promise<void> {
    if (this.options.queue.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#drainWaiters.push(resolve));
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    this.#stopPing();
    if (this.#inFlight) clearTimeout(this.#inFlight.timer);
    this.#inFlight = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
        socket.close(1001, "daemon stopping");
        setTimeout(() => {
          socket.terminate();
          resolve();
        }, 1000).unref();
      });
    }
    await this.options.queue.close();
  }

  #connect(): void {
    if (this.#closed || this.#refused !== undefined) return;
    const socket = new WebSocket(this.#url, {
      headers: { authorization: `Bearer ${this.options.token}` },
      handshakeTimeout: 10_000,
    });
    this.#socket = socket;

    socket.on("open", () => {
      if (socket !== this.#socket) return;
      this.#open = true;
      this.#server = undefined;
      this.#log.info(
        { pending: this.options.queue.size },
        this.#connectedOnce ? "reconnected to team server" : "connected to team server",
      );
      this.#connectedOnce = true;
      this.#startPing(socket);
      this.#flushControl();
      this.#pump();
    });
    socket.on("message", (data, isBinary) => {
      if (socket !== this.#socket || isBinary) return;
      this.#alive = true;
      this.#receive(data.toString());
    });
    socket.on("pong", () => {
      this.#alive = true;
    });
    socket.on("unexpected-response", (_req, res) => {
      const level = res.statusCode === 401 || res.statusCode === 403 ? "error" : "warn";
      this.#log[level]({ status: res.statusCode }, "team server refused the connection");
      socket.terminate();
    });
    socket.on("error", (err) => {
      if (socket === this.#socket)
        this.#log.debug({ err: err.message }, "team server socket error");
    });
    socket.on("close", () => {
      if (socket !== this.#socket) return;
      this.#onDisconnect();
    });
  }

  #onDisconnect(): void {
    const wasOpen = this.#open;
    this.#open = false;
    this.#socket = undefined;
    this.#stopPing();
    if (this.#inFlight) clearTimeout(this.#inFlight.timer);
    this.#inFlight = undefined;
    if (this.#closed || this.#refused !== undefined) return;
    if (wasOpen)
      this.#log.warn({ pending: this.options.queue.size }, "lost team server connection");
    const delay = Math.round(this.#retryMs * (0.75 + Math.random() * 0.5));
    this.#retryMs = Math.min(this.#retryMs * 2, this.options.maxRetryMs ?? 10_000);
    this.#retryTimer = setTimeout(() => this.#connect(), delay);
  }

  #receive(text: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const msg = IngestServerMessage.safeParse(json);
    if (!msg.success) {
      this.#log.warn("team server sent an invalid message");
      return;
    }
    if (msg.data.type === "error") {
      if (msg.data.code === "version") {
        this.#refuse(msg.data.message);
        return;
      }
      if (msg.data.code === "name_taken") {
        this.#nameTaken(msg.data.message);
        return;
      }
      this.#log.error({ message: msg.data.message }, "team server reported an error");
      return;
    }
    if (msg.data.type === "ingest_hello") {
      this.#nameTakenSince = undefined;
      this.#server = { app: msg.data.app, protocol: msg.data.protocol };
      if (msg.data.protocol !== INGEST_PROTOCOL_VERSION) {
        this.#refuse(
          `The team server speaks protocol ${msg.data.protocol} (Baton ${msg.data.app}); this daemon speaks ${INGEST_PROTOCOL_VERSION} (Baton ${BATON_VERSION}). Update whichever is older.`,
        );
        return;
      }
      this.options.onConnected?.();
      return;
    }
    if (this.#server === undefined && !this.#warnedNoHello) {
      this.#warnedNoHello = true;
      this.#log.warn(
        "the team server didn't say which version it runs; it's probably older than this daemon. Ask whoever runs it to update.",
      );
    }
    if (
      msg.data.type === "handoff_offer" ||
      msg.data.type === "handoff_write" ||
      msg.data.type === "handoff_code_request"
    ) {
      this.options.onHandoff?.(msg.data);
      return;
    }
    const inFlight = this.#inFlight;
    if (!inFlight || msg.data.batch !== inFlight.batch) return;
    clearTimeout(inFlight.timer);
    this.#retryMs = this.#minRetry;
    this.options.queue.ack(inFlight.count).then(
      () => {
        if (this.#inFlight === inFlight) this.#inFlight = undefined;
        if (this.options.queue.size === 0) this.#notifyDrained();
        this.#pump();
      },
      (err: unknown) => {
        this.#log.error({ err }, "could not record an ack; the batch will be sent again");
        if (this.#inFlight === inFlight) this.#inFlight = undefined;
        this.#pump();
      },
    );
  }

  #pump(): void {
    const socket = this.#socket;
    if (!this.#open || !socket || this.#inFlight || this.#closed) return;
    const items = this.options.queue.peek(
      this.options.batchEvents ?? 500,
      this.options.batchBytes ?? 1024 * 1024,
    );
    const first = items[0];
    if (!first) return;
    const batch = this.#nextBatch++;
    const events = items.map((i) => i.event);
    const repos: Record<string, RepoInfo> = {};
    for (const e of events) {
      const info = this.#repos.get(e.projectPath);
      if (info) repos[e.projectPath] = info;
    }
    const msg: PublishMessage = {
      type: "publish",
      batch,
      ...(first.backlog ? { backlog: true } : {}),
      events,
      ...(Object.keys(repos).length > 0 ? { repos } : {}),
    };
    const timer = setTimeout(() => {
      this.#log.warn({ batch }, "no ack from team server; reconnecting");
      socket.terminate();
    }, this.options.ackTimeoutMs ?? 30_000);
    this.#inFlight = { batch, count: items.length, timer };
    socket.send(JSON.stringify(msg));
  }

  #nameTaken(message: string): void {
    const now = Date.now();
    this.#nameTakenSince ??= now;
    if (now - this.#nameTakenSince >= (this.options.nameTakenGraceMs ?? 60_000)) {
      this.#refuse(message);
      return;
    }
    this.#log.warn({ message }, "team server says this name is in use; retrying");
  }

  #refuse(message: string): void {
    if (this.#refused !== undefined) return;
    this.#refused = message;
    this.#log.error(message);
    clearTimeout(this.#retryTimer);
    this.#socket?.close(1000, "refused");
    this.options.onRefused?.(message);
  }

  #startPing(socket: WebSocket): void {
    this.#alive = true;
    this.#pingTimer = setInterval(() => {
      if (!this.#alive) {
        this.#log.warn("team server stopped answering pings; reconnecting");
        socket.terminate();
        return;
      }
      this.#alive = false;
      socket.ping();
    }, this.options.pingMs ?? 10_000);
  }

  #stopPing(): void {
    clearInterval(this.#pingTimer);
    this.#pingTimer = undefined;
  }

  #notifyDrained(): void {
    const waiters = this.#drainWaiters;
    this.#drainWaiters = [];
    for (const wake of waiters) wake();
  }
}
