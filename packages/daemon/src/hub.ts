import {
  type AgentId,
  type BatonEvent,
  type CanvasMessage,
  type CanvasPositions,
  ClientMessage,
  type DomainLabel,
  type EventMessage,
  type EventsResponse,
  PROTOCOL_VERSION,
  projectName,
  type RepoInfo,
  SantaroSession,
  type ServerMessage,
  type SessionInfo,
  type Subscription,
  type TouchedFile,
} from "@baton/core";
import type { Logger } from "pino";
import { CanvasStore } from "./canvas-store.js";
import type { EventLog, LogEntry } from "./event-log.js";
import { NoteStore } from "./note-store.js";
import { RemovedSessions } from "./removed-sessions.js";
import { SessionContracts } from "./session-contracts.js";
import { type DomainTieBreaker, repoRoot, SessionDomains } from "./session-domains.js";
import { SessionFiles } from "./session-files.js";
import type { EventSink, PublishOptions } from "./sink.js";

export interface ClientSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly bufferedAmount: number;
}

export type HubOptions = {
  log: EventLog;
  activeWindowMs: number;
  maxSessions?: number | undefined;
  maxClientBufferBytes?: number;
  replayHighWaterBytes?: number;
  replayStallMs?: number;
  logger: Logger;
  now?: () => number;
  tieBreaker?: DomainTieBreaker;
  canvas?: CanvasStore;
  notes?: NoteStore;
  user?: string;
  removed?: RemovedSessions;
};

type SubscribeRequest = {
  session: Subscription;
  lastSeq?: number | undefined;
  epoch?: string | undefined;
};

export type Client = {
  socket: ClientSocket;
  session: Subscription;
  live: boolean;
  generation: number;
};

type SessionState = {
  santaro?: SantaroSession;
  agent: AgentId;
  projectPath: string;
  lastActivity: string;
  lastMs: number;
  seenMs: number;
  events: number;
  source?: string;
  repo?: RepoInfo;
};

const CLOSE_TOO_SLOW = 1013;
const REPLAY_BATCH = 256;
const REPLAY_POLL_MS = 10;

export const MAX_SESSIONS = 5000;

export class Hub implements EventSink {
  readonly #log: EventLog;
  readonly #sessions = new Map<string, SessionState>();
  readonly #domains: SessionDomains;
  readonly #files = new SessionFiles();
  readonly #contracts = new SessionContracts();
  readonly #canvas: CanvasStore;
  readonly #removed: RemovedSessions;
  readonly notes: NoteStore;
  readonly #clients = new Set<Client>();
  readonly #maxClientBufferBytes: number;
  readonly #replayHighWater: number;
  readonly #replayStallMs: number;
  readonly #now: () => number;

  constructor(readonly options: HubOptions) {
    this.#log = options.log;
    this.#maxClientBufferBytes = options.maxClientBufferBytes ?? 16 * 1024 * 1024;
    this.#replayHighWater = options.replayHighWaterBytes ?? 1024 * 1024;
    this.#replayStallMs = options.replayStallMs ?? 30_000;
    this.#now = options.now ?? Date.now;
    this.#domains = new SessionDomains(options.tieBreaker);
    this.#canvas = options.canvas ?? new CanvasStore();
    this.#removed = options.removed ?? new RemovedSessions();
    this.notes = options.notes ?? new NoteStore();
  }

  get epoch(): string {
    return this.#log.epoch;
  }

  get seq(): number {
    return this.#log.lastSeq;
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  publish(events: readonly BatonEvent[], options: PublishOptions = {}): void {
    this.accept(events, options);
  }

  accept(events: readonly BatonEvent[], options: PublishOptions = {}): number {
    let accepted = 0;
    for (const [dir, repo] of Object.entries(options.repos ?? {})) {
      this.#domains.setRepo(dir, repo);
      if (!repo.repoId) continue;
      for (const s of this.#sessions.values()) if (s.projectPath === dir) s.repo = repo;
    }
    for (const event of events) {
      if (this.#removed.has(event.sessionId)) continue;
      const entry = this.#log.append(event, options.backlog ?? false);
      if (!entry) continue;
      accepted++;
      this.#track(event, options.source);
      let data: string | undefined;
      for (const client of this.#clients) {
        if (!client.live || !matches(client.session, event)) continue;
        data ??= JSON.stringify(eventMessage(entry));
        this.#sendLive(client, data);
      }
    }
    return accepted;
  }

  entries(after: number, limit: number): EventsResponse {
    return {
      epoch: this.#log.epoch,
      firstSeq: this.#log.firstSeq,
      lastSeq: this.#log.lastSeq,
      events: this.#log.read(after, limit).map(eventMessage),
    };
  }

  connect(socket: ClientSocket, request: SubscribeRequest): Client {
    const client: Client = { socket, session: request.session, live: false, generation: 0 };
    this.#clients.add(client);
    this.#subscribe(client, request);
    return client;
  }

  disconnect(client: Client): void {
    this.#clients.delete(client);
  }

  receive(client: Client, raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.#write(client, { type: "error", message: "message is not valid JSON" });
      return;
    }
    const msg = ClientMessage.safeParse(json);
    if (!msg.success) {
      const issue = msg.error.issues[0];
      this.#write(client, {
        type: "error",
        message:
          `invalid message: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? ""}`.trim(),
      });
      return;
    }
    this.#subscribe(client, msg.data);
  }

  sessions(): SessionInfo[] {
    const cutoff = this.#now() - this.options.activeWindowMs;
    const infos = [...this.#sessions.entries()]
      .filter(([, s]) => s.seenMs >= cutoff)
      .sort(([, a], [, b]) => b.lastMs - a.lastMs || b.seenMs - a.seenMs)
      .map(([sessionId, s]) => this.#info(sessionId, s));
    return this.#withContractIssues(infos);
  }

  session(sessionId: string): SessionInfo | undefined {
    const s = this.#sessions.get(sessionId);
    if (!s) return undefined;
    const info = this.#info(sessionId, s);
    const cutoff = this.#now() - this.options.activeWindowMs;
    const peers = [...this.#sessions.entries()]
      .filter(([id, p]) => id !== sessionId && p.seenMs >= cutoff)
      .map(([id, p]) => this.#info(id, p));
    return this.#withContractIssues([info, ...peers])[0];
  }

  sessionSource(sessionId: string): string | undefined {
    return this.#sessions.get(sessionId)?.source;
  }

  sessionEvents(sessionId: string): BatonEvent[] {
    if (!this.#sessions.has(sessionId)) return [];
    return this.#log
      .read(this.#log.firstSeq - 1, Number.MAX_SAFE_INTEGER)
      .flatMap((e) => (e.event.sessionId === sessionId ? [e.event] : []));
  }

  removeSession(sessionId: string): boolean {
    const known = this.#sessions.has(sessionId);
    const dropped = this.#log.forgetSession(sessionId);
    if (!known && dropped === 0) return false;
    this.#sessions.delete(sessionId);
    this.#domains.forget(sessionId);
    this.#files.forget(sessionId);
    this.#contracts.forget(sessionId);
    this.#removed.add(sessionId);
    const key = `session:${sessionId}`;
    if (this.#canvas.remove([key]).length > 0) {
      this.broadcast({ type: "canvas", positions: {}, removed: [key] });
    }
    this.broadcast({ type: "session_removed", sessionId });
    this.options.logger.info({ sessionId, events: dropped }, "session removed by a viewer");
    return true;
  }

  broadcast(message: ServerMessage): void {
    const data = JSON.stringify(message);
    for (const client of this.#clients) if (client.live) this.#sendLive(client, data);
  }

  #info(sessionId: string, s: SessionState): SessionInfo {
    return {
      sessionId,
      agent: s.agent,
      projectPath: s.projectPath,
      projectName: s.santaro?.title ?? projectName(s.projectPath),
      ...(s.santaro ? { santaro: s.santaro } : {}),
      lastActivity: s.lastActivity,
      events: s.events,
      ...(s.source === undefined ? {} : { source: s.source }),
      ...this.#sessionRepo(s),
      domain: this.#domain(sessionId, s),
      ...((s.source ?? this.options.user) ? { user: s.source ?? this.options.user } : {}),
      ...this.#filesField(sessionId, s.projectPath),
    };
  }

  #domain(sessionId: string, session: SessionState): NonNullable<SessionInfo["domain"]> {
    const domain = this.#domains.domain(sessionId, session.projectPath);
    const delegated = session.santaro?.domain;
    if (!delegated || domain.source === "override") return domain;
    return {
      label: delegated,
      confidence: 1,
      reasons: ["Declared when the task was delegated"],
      source: "rules",
    };
  }

  #withContractIssues(infos: SessionInfo[]): SessionInfo[] {
    const entries = new Map(
      infos.map((i) => [
        i.sessionId,
        {
          sessionId: i.sessionId,
          group: i.repo?.repoId ?? i.projectPath,
          domain: i.domain?.label,
          root: this.#repoRoot(i.projectPath),
        },
      ]),
    );
    const issues = this.#contracts.issues(entries);
    return infos.map((i) => {
      const found = issues.get(i.sessionId);
      return found && found.length > 0 ? { ...i, contractIssues: found } : i;
    });
  }

  #filesField(sessionId: string, projectPath: string): { files?: TouchedFile[] } {
    const files = this.#files.files(sessionId, this.#repoRoot(projectPath));
    return files.length > 0 ? { files } : {};
  }

  #repoRoot(projectPath: string): string | null {
    const repo = this.#domains.repo(projectPath);
    if (!repo || repo.relativeCwd === null) return null;
    return repoRoot(projectPath, repo.relativeCwd);
  }

  canvasPositions(): CanvasPositions {
    return this.#canvas.all();
  }

  moveCanvasNodes(moved: CanvasPositions, remove: readonly string[] = []): CanvasPositions {
    const changed = this.#canvas.set(moved);
    const removed = this.#canvas.remove(remove.filter((k) => !(k in moved)));
    if (Object.keys(changed).length > 0 || removed.length > 0) {
      const message: CanvasMessage = {
        type: "canvas",
        positions: changed,
        ...(removed.length > 0 ? { removed } : {}),
      };
      const data = JSON.stringify(message);
      for (const client of this.#clients) this.#sendLive(client, data);
    }
    return changed;
  }

  #sessionRepo(s: SessionState): Pick<SessionInfo, "repo"> {
    const repo = this.#domains.repo(s.projectPath);
    if (repo?.repoId) s.repo = repo;
    const shown = repo?.repoId ? repo : (s.repo ?? repo);
    return shown ? { repo: shown } : {};
  }

  setDomainOverride(sessionId: string, label: DomainLabel | null): boolean {
    if (!this.#sessions.has(sessionId)) return false;
    this.#domains.setOverride(sessionId, label);
    return true;
  }

  #subscribe(client: Client, request: SubscribeRequest): void {
    client.session = request.session;
    client.live = false;
    const generation = ++client.generation;
    this.#write(client, {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      epoch: this.#log.epoch,
      seq: this.#log.lastSeq,
      session: request.session,
    });
    this.#write(client, { type: "canvas", positions: this.#canvas.all(), snapshot: true });
    this.#write(client, { type: "notes", notes: this.notes.all(), snapshot: true });

    const { lastSeq } = request;
    const resumable =
      lastSeq !== undefined &&
      (request.epoch === undefined || request.epoch === this.#log.epoch) &&
      lastSeq <= this.#log.lastSeq;
    const after = resumable ? lastSeq : this.#log.firstSeq - 1;
    this.#replay(client, generation, after).catch((err: unknown) => {
      this.options.logger.warn({ err }, "replay to a WebSocket client failed");
    });
  }

  async #replay(client: Client, generation: number, after: number): Promise<void> {
    let cursor = after;
    const current = () => client.generation === generation && this.#clients.has(client);
    while (current()) {
      const first = this.#log.firstSeq;
      if (cursor + 1 < first) {
        this.#write(client, { type: "gap", fromSeq: cursor + 1, toSeq: first - 1 });
        cursor = first - 1;
      }
      const batch = this.#log.read(cursor, REPLAY_BATCH);
      if (batch.length === 0) {
        client.live = true;
        return;
      }
      for (const entry of batch) {
        cursor = entry.seq;
        if (!matches(client.session, entry.event)) continue;
        this.#write(client, eventMessage(entry));
        if (client.socket.bufferedAmount > this.#replayHighWater) break;
      }
      if (client.socket.bufferedAmount > this.#replayHighWater) {
        if (!(await this.#drained(client, current))) return;
      }
    }
  }

  async #drained(client: Client, current: () => boolean): Promise<boolean> {
    const started = Date.now();
    while (client.socket.bufferedAmount > this.#replayHighWater) {
      if (!current()) return false;
      if (Date.now() - started > this.#replayStallMs) {
        this.#drop(client, "replay stalled");
        return false;
      }
      await new Promise((r) => setTimeout(r, REPLAY_POLL_MS));
    }
    return current();
  }

  #evict(): void {
    const max = this.options.maxSessions ?? MAX_SESSIONS;
    if (this.#sessions.size <= max) return;
    const oldest = [...this.#sessions.entries()]
      .sort(([, a], [, b]) => a.seenMs - b.seenMs)
      .slice(0, this.#sessions.size - max);
    for (const [id] of oldest) {
      this.#sessions.delete(id);
      this.#domains.forget(id);
      this.#files.forget(id);
      this.#contracts.forget(id);
    }
  }

  #track(event: BatonEvent, source: string | undefined): void {
    this.#domains.record(event);
    this.#files.record(event);
    this.#contracts.record(event);
    const ms = Date.parse(event.ts);
    const seenMs = this.#now();
    const s = this.#sessions.get(event.sessionId);
    const santaro = SantaroSession.safeParse(event.meta?.santaro);
    if (!s) {
      this.#sessions.set(event.sessionId, {
        agent: event.agent,
        projectPath: event.projectPath,
        lastActivity: event.ts,
        lastMs: ms,
        seenMs,
        events: 1,
        ...(santaro.success ? { santaro: santaro.data } : {}),
        ...(source === undefined ? {} : { source }),
      });
      this.#evict();
      return;
    }
    s.events++;
    if (santaro.success) s.santaro = santaro.data;
    if (event.meta?.santaroKind === "attempt") s.agent = event.agent;
    if (source !== undefined) s.source = source;
    s.seenMs = seenMs;
    if (event.projectPath) {
      const known = this.#domains.repo(s.projectPath);
      if (known?.repoId) s.repo = known;
      s.projectPath = event.projectPath;
    }
    if (ms >= s.lastMs) {
      s.lastMs = ms;
      s.lastActivity = event.ts;
    }
  }

  #sendLive(client: Client, data: string): void {
    if (client.socket.bufferedAmount > this.#maxClientBufferBytes) {
      this.#drop(client, "client too slow");
      return;
    }
    client.socket.send(data);
  }

  #write(client: Client, msg: ServerMessage): void {
    if (this.#clients.has(client)) client.socket.send(JSON.stringify(msg));
  }

  #drop(client: Client, reason: string): void {
    this.options.logger.warn({ reason }, "disconnecting a WebSocket client that is not keeping up");
    this.#clients.delete(client);
    client.socket.close(CLOSE_TOO_SLOW, reason);
  }
}

const matches = (session: Subscription, event: BatonEvent) =>
  session === "all" || session === event.sessionId;

const eventMessage = (entry: LogEntry): EventMessage => ({
  type: "event",
  seq: entry.seq,
  ...(entry.backlog ? { backlog: true } : {}),
  event: entry.event,
});
