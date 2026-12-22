import { randomUUID } from "node:crypto";
import type { BatonEvent } from "@baton/core";

export type LogEntry = { seq: number; backlog: boolean; event: BatonEvent };

export interface EventLog {
  readonly epoch: string;
  readonly lastSeq: number;
  readonly firstSeq: number;
  append(event: BatonEvent, backlog: boolean): LogEntry | undefined;
  read(after: number, limit: number): LogEntry[];
  forgetSession(sessionId: string): number;
}

export type MemoryEventLogOptions = {
  maxBytes: number;
  maxEvents?: number | undefined;
  onEvict?: (info: { seq: number; bytes: number; events: number }) => void;
};

const ENTRY_OVERHEAD_BYTES = 200;

type Stored = (LogEntry & { bytes: number }) | { seq: number; hole: true; bytes: 0 };

const isHole = (s: Stored): s is Extract<Stored, { hole: true }> => "hole" in s;

export class MemoryEventLog implements EventLog {
  readonly epoch = randomUUID();
  readonly #entries: (Stored | undefined)[] = [];
  #head = 0;
  readonly #ids = new Set<string>();
  #bytes = 0;
  #lastSeq = 0;
  #evicted = false;

  constructor(readonly options: MemoryEventLogOptions) {
    if (!(options.maxBytes > 0)) throw new RangeError("maxBytes must be positive");
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  get firstSeq(): number {
    return this.#entries[this.#head]?.seq ?? this.#lastSeq + 1;
  }

  get size(): number {
    return this.#entries.length - this.#head;
  }

  get bytes(): number {
    return this.#bytes;
  }

  append(event: BatonEvent, backlog: boolean): LogEntry | undefined {
    const key = dedupeKey(event);
    if (this.#ids.has(key)) return undefined;
    const bytes = Buffer.byteLength(JSON.stringify(event)) + ENTRY_OVERHEAD_BYTES;
    const stored: Stored = { seq: ++this.#lastSeq, backlog, event, bytes };
    this.#entries.push(stored);
    this.#ids.add(key);
    this.#bytes += bytes;
    this.#evict();
    return { seq: stored.seq, backlog, event };
  }

  read(after: number, limit: number): LogEntry[] {
    const out: LogEntry[] = [];
    for (let i = this.#indexAfter(after); i < this.#entries.length && out.length < limit; i++) {
      const s = this.#entries[i];
      if (s && !isHole(s)) out.push({ seq: s.seq, backlog: s.backlog, event: s.event });
    }
    return out;
  }

  forgetSession(sessionId: string): number {
    let removed = 0;
    for (let i = this.#head; i < this.#entries.length; i++) {
      const s = this.#entries[i];
      if (!s || isHole(s) || s.event.sessionId !== sessionId) continue;
      this.#entries[i] = { seq: s.seq, hole: true, bytes: 0 };
      this.#bytes -= s.bytes;
      this.#ids.delete(dedupeKey(s.event));
      removed++;
    }
    return removed;
  }

  #indexAfter(after: number): number {
    const first = this.firstSeq;
    return this.#head + Math.max(0, after + 1 - first);
  }

  #evict(): void {
    const { maxBytes, maxEvents } = this.options;
    const over = () =>
      this.size > 1 &&
      (this.#bytes > maxBytes || (maxEvents !== undefined && this.size > maxEvents));
    if (!over()) return;
    if (!this.#evicted) {
      this.#evicted = true;
      this.options.onEvict?.({ seq: this.firstSeq, bytes: this.#bytes, events: this.size });
    }
    while (over()) {
      const oldest = this.#entries[this.#head];
      if (!oldest) break;
      this.#entries[this.#head] = undefined;
      this.#head++;
      this.#bytes -= oldest.bytes;
      if (!isHole(oldest)) this.#ids.delete(dedupeKey(oldest.event));
    }
    if (this.#head > 1024 && this.#head * 2 > this.#entries.length) {
      this.#entries.splice(0, this.#head);
      this.#head = 0;
    }
  }
}

const dedupeKey = (event: BatonEvent): string => `${event.sessionId}\u0000${event.id}`;
