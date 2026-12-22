import type { BatonEvent } from "@baton/core";

type Listener = () => void;

const EMPTY: readonly BatonEvent[] = Object.freeze([]);

class SessionLog {
  readonly events: BatonEvent[] = [];
  readonly ids = new Set<string>();
  snapshot: readonly BatonEvent[] = EMPTY;
  dirty = false;
}

export type EventStoreOptions = {
  schedule?: (flush: () => void) => void;
};

export class EventStore {
  readonly #sessions = new Map<string, SessionLog>();
  readonly #listeners = new Map<string, Set<Listener>>();
  readonly #sessionListeners = new Set<Listener>();
  readonly #dirty = new Set<string>();
  readonly #schedule: (flush: () => void) => void;
  #scheduled = false;
  #newSession = false;

  constructor(options: EventStoreOptions = {}) {
    this.#schedule = options.schedule ?? queueMicrotask;
  }

  add(event: BatonEvent): boolean {
    let log = this.#sessions.get(event.sessionId);
    if (!log) {
      log = new SessionLog();
      this.#sessions.set(event.sessionId, log);
      this.#newSession = true;
    }
    if (log.ids.has(event.id)) return false;
    log.ids.add(event.id);
    insertBySeq(log.events, event);
    log.dirty = true;
    this.#dirty.add(event.sessionId);
    this.#requestFlush();
    return true;
  }

  remove(sessionId: string): void {
    if (!this.#sessions.delete(sessionId)) return;
    this.#dirty.add(sessionId);
    this.#newSession = true;
    this.#requestFlush();
  }

  events(sessionId: string): readonly BatonEvent[] {
    const log = this.#sessions.get(sessionId);
    if (!log) return EMPTY;
    if (log.dirty) {
      log.snapshot = log.events.slice();
      log.dirty = false;
    }
    return log.snapshot;
  }

  lastTs(sessionId: string): string | undefined {
    return this.#sessions.get(sessionId)?.events.at(-1)?.ts;
  }

  sessionIds(): string[] {
    return [...this.#sessions.keys()];
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    let set = this.#listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.#listeners.set(sessionId, set);
    }
    const listeners = set;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  subscribeSessions(listener: Listener): () => void {
    this.#sessionListeners.add(listener);
    return () => {
      this.#sessionListeners.delete(listener);
    };
  }

  #requestFlush(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    this.#schedule(() => this.flush());
  }

  flush(): void {
    this.#scheduled = false;
    const dirty = [...this.#dirty];
    this.#dirty.clear();
    for (const id of dirty) for (const l of this.#listeners.get(id) ?? []) l();
    if (this.#newSession) {
      this.#newSession = false;
      for (const l of this.#sessionListeners) l();
    }
  }
}

function insertBySeq(events: BatonEvent[], event: BatonEvent): void {
  const last = events.at(-1);
  if (!last || last.seq <= event.seq) {
    events.push(event);
    return;
  }
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((events[mid]?.seq ?? 0) <= event.seq) lo = mid + 1;
    else hi = mid;
  }
  events.splice(lo, 0, event);
}
