import {
  type BatonEvent,
  type CanvasPoint,
  type DomainLabel,
  maskEventSecrets,
  type SessionInfo,
} from "@baton/core";
import type { Logger } from "pino";
import { AgentPreferenceStore } from "./agent-catalog.js";
import { CanvasStore } from "./canvas-store.js";
import { ConversationStore } from "./conversation-store.js";
import { MemoryEventLog } from "./event-log.js";
import { Hub } from "./hub.js";
import { NoteStore } from "./note-store.js";
import { RepoResolver } from "./repo-info.js";
import { RepoTaggingSink } from "./repo-sink.js";
import { watchSantaro } from "./santaro.js";
import type { EventSink, PublishOptions } from "./sink.js";

export class LocalSessions implements EventSink {
  readonly conversations: ConversationStore;
  readonly agentPreferences: AgentPreferenceStore;
  readonly notes: NoteStore;
  readonly #catalog: Hub;
  readonly #published: CanvasStore;
  readonly #publisher: EventSink;
  #pending: Promise<unknown> = Promise.resolve();
  #stopSantaro?: () => Promise<void>;

  constructor(
    logger: Logger,
    publisher: EventSink,
    file?: string,
    readonly onShare?: (id: string, point: CanvasPoint) => Promise<void>,
  ) {
    this.#catalog = new Hub({
      logger,
      log: new MemoryEventLog({ maxBytes: 32 * 1024 * 1024 }),
      activeWindowMs: 24 * 60 * 60 * 1000,
    });
    this.#published = new CanvasStore({ logger, ...(file ? { file } : {}) });
    this.#publisher = publisher;
    this.conversations = new ConversationStore(file && `${file}.conversations`);
    this.agentPreferences = new AgentPreferenceStore(file && `${file}.agent-preferences.json`);
    for (const saved of this.conversations.records.values()) this.observe(saved.events);
    this.notes = new NoteStore({ logger, ...(file ? { file: `${file}.notes.json` } : {}) });
  }

  async start(logger: Logger): Promise<void> {
    await Promise.all([this.#published.load(), this.notes.load()]);
    this.#stopSantaro = watchSantaro(new RepoTaggingSink(this, new RepoResolver()), logger);
  }

  async close(): Promise<void> {
    await this.#stopSantaro?.();
    await this.#pending;
    await Promise.all([this.#published.flush(), this.notes.flush()]);
  }

  publish(events: readonly BatonEvent[], options?: PublishOptions): Promise<void> {
    return this.#inOrder(async () => {
      this.#catalog.publish(events, options);
      const shared = events.filter((event) => this.isPublished(event.sessionId));
      if (shared.length) await this.#publisher.publish(shared.map(maskEventSecrets), options);
    });
  }

  observe(events: readonly BatonEvent[], options?: PublishOptions): void {
    this.#catalog.publish(events, options);
  }

  setDomain(id: string, label: DomainLabel | null): SessionInfo | undefined {
    if (!this.#catalog.setDomainOverride(id, label)) return undefined;
    return this.#catalog.session(id);
  }

  list(): SessionInfo[] {
    const sessions = this.#catalog.sessions();
    const present = new Set(sessions.map((s) => s.sessionId));
    for (const { run, events } of this.conversations.records.values()) {
      const ids = run.promptSession
        ? [`santaro-prompt:${run.id}`, `santaro-orchestrator:${run.id}`]
        : [`santaro-orchestrator:${run.id}`];
      for (const id of ids) {
        const matching = events.filter((event) => event.sessionId === id);
        const latest = matching.at(-1);
        if (!latest) continue;
        const saved = this.#catalog.session(id);
        const santaro = id.startsWith("santaro-prompt:")
          ? { role: "prompt" as const, title: run.title }
          : {
              role: "orchestrator" as const,
              title: run.title,
              ...(run.promptSession ? { parentSessionId: `santaro-prompt:${run.id}` } : {}),
            };
        if (present.has(id)) {
          const index = sessions.findIndex((session) => session.sessionId === id);
          if (index >= 0 && saved) sessions[index] = { ...saved, santaro };
        } else {
          sessions.push(
            saved ?? {
              sessionId: id,
              agent: latest.agent,
              projectPath: run.cwd,
              projectName: run.title,
              lastActivity: latest.ts,
              events: matching.length,
              santaro,
            },
          );
        }
      }
    }
    return sessions;
  }

  history(id: string): BatonEvent[] {
    const live = this.#catalog.sessionEvents(id);
    const archived = this.conversations.records.get(
      id.replace(/^santaro-(?:prompt|orchestrator):/, ""),
    );
    if (!/^santaro-(?:prompt|orchestrator):/.test(id) || !archived) return live;
    const combined = new Map(
      [...archived.events.filter((event) => event.sessionId === id), ...live].map((event) => [
        event.id,
        event,
      ]),
    );
    return [...combined.values()].sort((a, b) => a.ts.localeCompare(b.ts));
  }

  isPublished(id: string): boolean {
    return this.#published.has(`session:${id}`);
  }

  share(id: string, point: CanvasPoint): Promise<SessionInfo | undefined> {
    return this.#inOrder(async () => {
      const session = this.#catalog.session(id);
      if (!session) return undefined;
      const events = this.history(id);
      if (events.length === 0) return undefined;
      await this.onShare?.(id, point);
      await this.#publisher.publish(events.map(maskEventSecrets), { backlog: true });
      this.#published.set({ [`session:${id}`]: point });
      await this.#published.flush();
      return session;
    });
  }

  #inOrder<T>(write: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(write);
    this.#pending = result.catch(() => undefined);
    return result;
  }
}
