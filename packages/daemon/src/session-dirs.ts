import type { BatonEvent } from "@baton/core";
import type { EventSink, PublishOptions } from "./sink.js";

const MAX_SESSIONS = 5000;

export class SessionDirs implements EventSink {
  readonly #dirs = new Map<string, string>();

  constructor(readonly inner: EventSink) {}

  publish(events: readonly BatonEvent[], options?: PublishOptions): void | Promise<void> {
    for (const event of events) {
      if (this.#dirs.get(event.sessionId) === event.projectPath) continue;
      this.#dirs.delete(event.sessionId);
      this.#dirs.set(event.sessionId, event.projectPath);
      if (this.#dirs.size > MAX_SESSIONS) {
        const oldest = this.#dirs.keys().next().value;
        if (oldest !== undefined) this.#dirs.delete(oldest);
      }
    }
    return this.inner.publish(events, options);
  }

  get(sessionId: string): string | undefined {
    return this.#dirs.get(sessionId);
  }
}
