import { appendFile, mkdir, readFile, rename, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BatonEvent } from "@baton/core";
import type { Logger } from "pino";
import { z } from "zod";

export type QueuedEvent = { backlog: boolean; event: BatonEvent };

const QueueLine = z.object({ b: z.literal(true).optional(), e: BatonEvent });
const AckFile = z.object({ ackedBytes: z.number().int().nonnegative() });

type Entry = QueuedEvent & { bytes: number };

export type DiskQueueOptions = {
  dir: string;
  maxBytes: number;
  logger: Logger;
};

const COMPACT_BYTES = 4 * 1024 * 1024;

export class DiskQueue {
  readonly #file: string;
  readonly #ackFile: string;
  readonly #entries: Entry[] = [];
  #head = 0;
  #bytes = 0;
  #ackedBytes = 0;
  #io: Promise<void> = Promise.resolve();
  #waiters: (() => void)[] = [];
  #closed = false;

  private constructor(readonly options: DiskQueueOptions) {
    this.#file = join(options.dir, "queue.jsonl");
    this.#ackFile = join(options.dir, "queue.ack");
  }

  static async open(options: DiskQueueOptions): Promise<DiskQueue> {
    if (!(options.maxBytes > 0)) throw new RangeError("maxBytes must be positive");
    const queue = new DiskQueue(options);
    await mkdir(options.dir, { recursive: true });
    await queue.#load();
    return queue;
  }

  get size(): number {
    return this.#entries.length - this.#head;
  }

  get bytes(): number {
    return this.#bytes;
  }

  async push(items: readonly QueuedEvent[]): Promise<void> {
    if (items.length === 0) return;
    const lines = items.map((item) => `${JSON.stringify(toLine(item))}\n`);
    const entries = items.map((item, i) => ({
      ...item,
      bytes: Buffer.byteLength(lines[i] ?? ""),
    }));
    const added = entries.reduce((sum, e) => sum + e.bytes, 0);
    while (!this.#closed && this.#bytes > 0 && this.#bytes + added > this.options.maxBytes) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
    this.#bytes += added;
    try {
      await this.#write(async () => {
        await appendFile(this.#file, lines.join(""));
        this.#entries.push(...entries);
      });
    } catch (err) {
      this.#bytes -= added;
      throw err;
    }
  }

  peek(maxEvents: number, maxBytes: number): QueuedEvent[] {
    const out: QueuedEvent[] = [];
    let bytes = 0;
    for (let i = this.#head; i < this.#entries.length && out.length < maxEvents; i++) {
      const entry = this.#entries[i];
      if (!entry) break;
      if (out.length > 0 && (entry.backlog !== out[0]?.backlog || bytes + entry.bytes > maxBytes)) {
        break;
      }
      out.push({ backlog: entry.backlog, event: entry.event });
      bytes += entry.bytes;
    }
    return out;
  }

  async ack(count: number): Promise<void> {
    const n = Math.min(count, this.size);
    if (n <= 0) return;
    let freed = 0;
    for (let i = 0; i < n; i++) freed += this.#entries[this.#head + i]?.bytes ?? 0;
    this.#head += n;
    this.#bytes -= freed;
    this.#ackedBytes += freed;
    if (this.#head > 1024 && this.#head * 2 > this.#entries.length) {
      this.#entries.splice(0, this.#head);
      this.#head = 0;
    }
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
    await this.#write(() => this.#persistAck());
  }

  async close(): Promise<void> {
    this.#closed = true;
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
    await this.#io;
  }

  #write(op: () => Promise<void>): Promise<void> {
    const next = this.#io.then(op);
    this.#io = next.catch((err: unknown) => {
      this.options.logger.error({ err }, "could not write the send queue");
    });
    return next;
  }

  async #persistAck(): Promise<void> {
    if (this.size === 0) {
      await truncate(this.#file, 0);
      this.#ackedBytes = 0;
    } else if (this.#ackedBytes >= COMPACT_BYTES && this.#ackedBytes > this.#bytes) {
      const rest = this.#entries
        .slice(this.#head)
        .map((e) => `${JSON.stringify(toLine(e))}\n`)
        .join("");
      await atomicWrite(this.#file, rest);
      this.#ackedBytes = 0;
    }
    await atomicWrite(this.#ackFile, JSON.stringify({ ackedBytes: this.#ackedBytes }));
  }

  async #load(): Promise<void> {
    const ack = await readFile(this.#ackFile, "utf8").then(
      (text) => AckFile.safeParse(safeJson(text)),
      () => undefined,
    );
    const data = await readFile(this.#file).catch(() => Buffer.alloc(0));
    let start = ack?.success ? Math.min(ack.data.ackedBytes, data.length) : 0;
    if (start > 0 && data[start - 1] !== 0x0a) start = 0;
    this.#ackedBytes = start;

    const end = data.lastIndexOf(0x0a) + 1;
    if (end < data.length) await truncate(this.#file, end);

    let skipped = 0;
    let offset = start;
    while (offset < end) {
      const nl = data.indexOf(0x0a, offset);
      const raw = data.subarray(offset, nl);
      const bytes = nl + 1 - offset;
      offset = nl + 1;
      const line = QueueLine.safeParse(safeJson(raw.toString("utf8")));
      if (!line.success) {
        skipped++;
        continue;
      }
      this.#entries.push({ backlog: line.data.b === true, event: line.data.e, bytes });
      this.#bytes += bytes;
    }
    if (this.size > 0 || skipped > 0) {
      this.options.logger.info(
        { events: this.size, bytes: this.#bytes, skipped },
        "loaded unsent events from the send queue",
      );
    }
  }
}

function toLine(item: QueuedEvent): z.infer<typeof QueueLine> {
  return item.backlog ? { b: true, e: item.event } : { e: item.event };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function atomicWrite(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}
