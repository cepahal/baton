import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BatonEvent } from "@baton/core";
import { type FSWatcher, watch } from "chokidar";
import type { Logger } from "pino";
import { limitConcurrency } from "./limit.js";
import { isCompressed, openLog, zstdAvailable } from "./log-file.js";
import { mergeByTime } from "./merge.js";
import type { EventSink } from "./sink.js";
import { belongsTo, cursorSessionInfo, type LogSource, logKey, sessionKey } from "./sources.js";
import type { StateStore } from "./state-store.js";
import { errnoCode, type PartOptions, TranscriptTail } from "./tail.js";

export type WatcherOptions = {
  sources: readonly LogSource[];
  watchMissingRoots?: boolean;
  sink: EventSink;
  state: StateStore;
  logger: Logger;
  backlogPerSession: number;
  activeWindowMs: number;
  recentPerAgent?: number;
  concurrency?: number;
  poll?: boolean;
  pollIntervalMs?: number;
  sweepIntervalMs?: number;
  folderCheckMs?: number;
  now?: () => number;
};

type Job = {
  running: boolean;
  again: boolean;
  paths: Set<string>;
  idle: Promise<void>;
  recheck?: NodeJS.Timeout | undefined;
};

type Opened = { active: boolean; backlog: BatonEvent[]; missed: BatonEvent[] };

type Group = { key: string; source: LogSource; paths: string[] };

const RETRY_MS = 250;
const RETRIES = 3;
const RECHECK_MS = 150;
const SWEEP_MS = 1000;
const FOLDER_CHECK_MS = 5000;

type Stamp = { size: number; mtimeMs: number; ctimeMs: number };

function rewrittenInPlace(offset: number, now: Stamp, before: Stamp | undefined): boolean {
  if (!before || now.size !== offset || before.size !== offset) return false;
  return now.mtimeMs !== before.mtimeMs || now.ctimeMs !== before.ctimeMs;
}

async function stampOf(path: string): Promise<Stamp | undefined> {
  return stat(path).then(
    ({ size, mtimeMs, ctimeMs }) => ({ size, mtimeMs, ctimeMs }),
    () => undefined,
  );
}

export class TranscriptWatcher {
  readonly #tails = new Map<string, TranscriptTail>();
  readonly #jobs = new Map<string, Job>();
  readonly #limit: ReturnType<typeof limitConcurrency>;
  readonly #log: Logger;
  #sources: LogSource[] = [];
  #watcher: FSWatcher | undefined;
  #sweep: NodeJS.Timeout | undefined;
  #folderCheck: NodeJS.Timeout | undefined;
  #checkingFolders = false;
  readonly #folders = new Map<string, number>();
  readonly #stamps = new Map<string, Stamp>();
  #closed = false;

  constructor(readonly options: WatcherOptions) {
    this.#limit = limitConcurrency(options.concurrency ?? 8);
    this.#log = options.logger;
  }

  get fileCount(): number {
    let n = 0;
    for (const tail of this.#tails.values()) n += tail.parts.length;
    return n;
  }

  async start(): Promise<void> {
    for (const source of this.options.sources) {
      const dir = await stat(source.dir).catch(() => undefined);
      if (dir?.isDirectory()) this.#sources.push(source);
      else
        this.#log.info({ agent: source.agent, dir: source.dir }, "no session logs here; skipping");
    }
    if (this.#sources.length === 0 && !this.options.watchMissingRoots) {
      const dirs = this.options.sources.map((s) => s.dir).join(", ");
      throw new Error(
        `no session log directory found: ${dirs} (run Claude Code, Codex or Cursor once, or pass --projects-dir / --codex-dir / --cursor-dir)`,
      );
    }

    const files = await this.#listAll();
    if (!zstdAvailable() && files.some(isCompressed)) {
      this.#log.warn("this Node.js has no zstd support (needs 22.15+): skipping .zst session logs");
    }
    const groups = this.#group(files);
    const recent = await this.#mostRecent(groups);
    const opened = await Promise.all(
      groups.map((g) => this.#limit(() => this.#open(g, recent.has(g.key)))),
    );
    await this.#rememberStamps(files);
    this.#pruneState(new Set(files.map(logKey)));

    const backlog = opened.flatMap((r) => r.backlog);
    const missed = opened.flatMap((r) => r.missed);
    if (backlog.length > 0) await this.#publish(mergeByTime(backlog), true);
    if (missed.length > 0) await this.#publish(mergeByTime(missed), false);
    const dirs = Object.fromEntries(this.#sources.map((s) => [s.agent, s.dir]));
    this.#log.info(
      {
        dirs,
        files: files.length,
        sessions: groups.length,
        activeSessions: opened.filter((r) => r.active).length,
        backlogEvents: backlog.length,
        missedEvents: missed.length,
      },
      "read existing transcripts",
    );

    this.#watcher = watch(
      this.#sources.map((source) => source.dir),
      {
        ignoreInitial: true,
        ignored: (path, stats) => stats?.isFile() === true && !this.#sourceOf(path),
        usePolling: this.options.poll ?? false,
        interval: this.options.pollIntervalMs ?? 500,
      },
    )
      .on("add", (path) => this.#schedule(path))
      .on("change", (path) => this.#schedule(path))
      .on("unlink", (path) => this.#schedule(path))
      .on("error", (err) => this.#log.error({ err }, "file watcher error"));
    if (this.#sources.length > 0) {
      await new Promise<void>((resolve) => this.#watcher?.once("ready", resolve));
    }
    const known = [...this.#tails.values()].flatMap((t) => t.parts.map((p) => p.path));
    const now = await this.#listAll().catch(() => []);
    const late = now.filter((path) => !this.#tailFor(path)?.has(path));
    if (late.length > 0) this.#watcher?.add([...new Set(late.map((path) => dirname(path)))]);
    for (const path of new Set([...known, ...now])) this.#schedule(path);
    const sweepMs = this.options.sweepIntervalMs ?? SWEEP_MS;
    if (sweepMs > 0) this.#sweep = setInterval(() => void this.#sweepSizes(), sweepMs);
    const folderMs = this.options.folderCheckMs ?? FOLDER_CHECK_MS;
    if (folderMs > 0) this.#folderCheck = setInterval(() => void this.#checkFolders(), folderMs);
    this.#log.info({ dirs }, "watching for transcript changes");
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#sweep);
    clearInterval(this.#folderCheck);
    for (const job of this.#jobs.values()) clearTimeout(job.recheck);
    await this.#watcher?.close();
    await this.idle();
  }

  async idle(): Promise<void> {
    for (;;) {
      const running = [...this.#jobs.values()].filter((j) => j.running);
      if (running.length === 0) return;
      await Promise.all(running.map((j) => j.idle));
    }
  }

  async #checkFolders(): Promise<void> {
    if (this.#checkingFolders) return;
    this.#checkingFolders = true;
    for (const source of this.#sources) {
      if (!this.#folders.has(source.dir)) this.#folders.set(source.dir, -1);
    }
    for (const dir of this.#folders.keys()) {
      if (this.#closed) break;
      await this.#checkFolder(dir);
    }
    this.#checkingFolders = false;
  }

  async #checkFolder(dir: string): Promise<void> {
    const info = await stampOf(dir);
    if (!info) {
      this.#folders.delete(dir);
      return;
    }
    if (this.#folders.get(dir) === info.mtimeMs) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!this.#folders.has(path)) this.#folders.set(path, -1);
      } else if (!this.#tailFor(path)?.has(path)) {
        this.#schedule(path);
      }
    }
    this.#folders.set(dir, info.mtimeMs);
  }

  async #sweepSizes(): Promise<void> {
    if (this.options.watchMissingRoots) {
      for (const source of this.options.sources) {
        if (this.#sources.includes(source)) continue;
        const directory = await stat(source.dir).catch(() => undefined);
        if (this.#closed) return;
        if (!directory?.isDirectory() || this.#sources.includes(source)) continue;
        this.#sources.push(source);
        this.#watcher?.add(source.dir);
        for (const path of await listLogs(source).catch(() => [])) this.#schedule(path);
      }
    }
    const parts = [...this.#tails.values()]
      .flatMap((tail) => tail.parts.map((part) => ({ tail, part })))
      .filter(({ part }) => !part.sealed);
    await Promise.all(
      parts.map(async ({ tail, part }) => {
        const info = await stampOf(part.path);
        if (!info) return;
        const key = logKey(part.path);
        const rewritten =
          tail.agent === "cursor" && rewrittenInPlace(part.offset, info, this.#stamps.get(key));
        const changed = info.size !== part.offset || rewritten;
        const running = this.#jobs.get(this.#keyOf(part.path))?.running;
        if (changed) {
          if (!running) this.#schedule(part.path);
        } else {
          this.#stamps.set(key, info);
        }
      }),
    );
  }

  #keyOf(path: string): string {
    const source = this.#sourceOf(path);
    return source ? sessionKey(source, path) : path;
  }

  #sourceOf(path: string): LogSource | undefined {
    return this.#sources.find((s) => belongsTo(s, path));
  }

  #tailFor(path: string): TranscriptTail | undefined {
    const source = this.#sourceOf(path);
    return source && this.#tails.get(sessionKey(source, path));
  }

  async #listAll(): Promise<string[]> {
    const lists = await Promise.all(this.#sources.map((s) => listLogs(s)));
    return lists.flat();
  }

  #group(files: string[]): Group[] {
    const byLog = new Map<string, string>();
    for (const path of files) {
      const key = logKey(path);
      const seen = byLog.get(key);
      if (seen === undefined || isCompressed(seen)) byLog.set(key, path);
    }
    const groups = new Map<string, Group>();
    for (const path of [...byLog.values()].sort()) {
      const source = this.#sourceOf(path);
      if (!source) continue;
      const key = sessionKey(source, path);
      const group = groups.get(key);
      if (group) group.paths.push(path);
      else groups.set(key, { key, source, paths: [path] });
    }
    return [...groups.values()];
  }

  async #open({ key, source, paths }: Group, forceActive = false): Promise<Opened> {
    try {
      const now = (this.options.now ?? Date.now)();
      const recent = await Promise.all(
        paths.map(async (p) => (await stat(p)).mtimeMs >= now - this.options.activeWindowMs),
      );
      let active = forceActive || recent.some(Boolean);
      let resumed = false;
      const parts: { path: string; options: PartOptions }[] = [];
      for (const path of paths) {
        const saved = this.options.state.get(logKey(path));
        if (isCompressed(path) && !active) {
          parts.push({ path, options: { sealed: true } });
          continue;
        }
        const { size, ino } = await openLog(path);
        const resumeAt =
          saved !== undefined &&
          saved.offset <= size &&
          (saved.ino === undefined || ino === undefined || saved.ino === ino)
            ? saved.offset
            : undefined;
        if (resumeAt !== undefined) resumed = true;
        if (resumeAt !== undefined && size > resumeAt) active = true;
        parts.push({ path, options: { offset: resumeAt ?? size, ino } });
      }

      const [first, ...rest] = parts;
      if (!first) return { active: false, backlog: [], missed: [] };
      const tail = this.#tail(source, first.path, first.options);
      for (const part of rest) tail.addPart(part.path, part.options);
      this.#tails.set(key, tail);
      if (!active) {
        this.#saveOffsets(tail);
        return { active, backlog: [], missed: [] };
      }
      const backlog = await tail.warmUp(this.options.backlogPerSession);
      const { events: missed } = resumed ? await tail.catchUp() : { events: [] };
      this.#saveOffsets(tail);
      return { active, backlog, missed };
    } catch (err) {
      this.#log.warn({ files: paths, err }, "could not read transcript at startup");
      return { active: false, backlog: [], missed: [] };
    }
  }

  async #mostRecent(groups: Group[]): Promise<Set<string>> {
    const n = this.options.recentPerAgent ?? 0;
    if (n <= 0) return new Set();
    const dated = await Promise.all(
      groups.map(async (g) => {
        const times = await Promise.all(
          g.paths.map((p) =>
            stat(p).then(
              (s) => s.mtimeMs,
              () => 0,
            ),
          ),
        );
        return { g, mtime: Math.max(0, ...times) };
      }),
    );
    const keys = new Set<string>();
    for (const source of this.#sources) {
      const newest = dated
        .filter((d) => d.g.source.agent === source.agent)
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, n);
      for (const d of newest) keys.add(d.g.key);
    }
    return keys;
  }

  #tail(source: LogSource, path: string, options: PartOptions): TranscriptTail {
    const log = this.#log.child({ file: path });
    const cursor = source.agent === "cursor" ? cursorSessionInfo(source, path) : undefined;
    return new TranscriptTail(path, {
      ...options,
      agent: source.agent,
      parser: {
        ...(cursor ?? {}),
        ...(source.agent === "cursor" ? { fallbackTimestamp: new Date().toISOString() } : {}),
        onWarning: (w) => log.warn({ line: w.line, reason: w.reason }, "skipped transcript line"),
        debug: (message) => log.debug(message),
      },
    });
  }

  #schedule(path: string, recheck = false): void {
    if (this.#closed) return;
    const source = this.#sourceOf(path);
    if (!source) return;
    const key = sessionKey(source, path);
    const current = this.#jobs.get(key);
    clearTimeout(current?.recheck);
    if (current?.running) {
      current.paths.add(path);
      current.again = true;
      return;
    }
    let done = () => {};
    const job: Job = {
      running: true,
      again: false,
      paths: new Set([path]),
      idle: new Promise((r) => (done = r)),
    };
    this.#jobs.set(key, job);
    void (async () => {
      let grew = false;
      do {
        job.again = false;
        const paths = [...job.paths];
        job.paths.clear();
        if (await this.#read(key, source, paths)) grew = true;
      } while (job.again && !this.#closed);
      job.running = false;
      if (!this.#closed && (grew || !recheck)) {
        job.recheck = setTimeout(() => this.#schedule(path, true), RECHECK_MS);
      }
      done();
    })();
  }

  async #read(key: string, source: LogSource, paths: string[]): Promise<boolean> {
    let tail = this.#tails.get(key);
    for (const path of paths.sort()) {
      if (tail?.has(path) || !(await exists(path))) continue;
      if (tail) {
        tail.addPart(path);
        this.#log.info({ file: path }, "new segment of a known session");
      } else {
        tail = this.#tail(source, path, {});
        this.#tails.set(key, tail);
        this.#log.info({ file: path }, "new transcript");
      }
    }
    if (!tail) return false;
    const before = tail.bytesRead;
    if (source.agent === "cursor" && (await this.#cursorWasRewritten(tail, paths))) {
      tail.rereadCursorHistory();
    }
    await this.#rememberStamps(paths);

    for (let attempt = 0; ; attempt++) {
      try {
        if (!tail.warm) {
          if (!(await tail.changed())) {
            this.#saveOffsets(tail);
            return false;
          }
          const history = await tail.warmUp(this.options.backlogPerSession);
          if (history.length > 0) await this.#publish(history, true);
        }
        const { events, reset, gone } = await tail.catchUp();
        if (reset) {
          this.#log.info({ file: tail.path }, "transcript shrank or was replaced; rereading it");
        }
        if (events.length > 0) await this.#publish(events, false);
        for (const path of gone) {
          this.options.state.delete(logKey(path));
          this.#log.info({ file: path }, "transcript removed");
        }
        if (tail.parts.length === 0) {
          this.#tails.delete(key);
          return false;
        }
        this.#saveOffsets(tail);
        return reset || tail.bytesRead !== before;
      } catch (err) {
        const code = errnoCode(err);
        const locked = code === "EBUSY" || code === "EPERM" || code === "EACCES";
        if (!locked || attempt >= RETRIES) {
          this.#log.warn({ file: tail.path, err }, "could not read transcript");
          return false;
        }
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    }
  }

  async #rememberStamps(paths: readonly string[]): Promise<void> {
    await Promise.all(
      paths.map(async (path) => {
        const stamp = await stampOf(path);
        if (stamp) this.#stamps.set(logKey(path), stamp);
      }),
    );
  }

  async #cursorWasRewritten(tail: TranscriptTail, paths: readonly string[]): Promise<boolean> {
    const parts = new Map(tail.parts.map((part) => [part.path, part]));
    for (const path of paths) {
      const part = parts.get(path);
      if (!part) continue;
      const current = await stampOf(path);
      if (current && rewrittenInPlace(part.offset, current, this.#stamps.get(logKey(path)))) {
        return true;
      }
    }
    return false;
  }

  #saveOffsets(tail: TranscriptTail): void {
    for (const part of tail.parts) {
      if (part.sealed) continue;
      const { ino } = part;
      this.options.state.set(logKey(part.path), { offset: part.offset, ...(ino ? { ino } : {}) });
    }
  }

  #pruneState(present: Set<string>): void {
    for (const key of this.options.state.keys()) {
      if (!present.has(key)) this.options.state.delete(key);
    }
  }

  async #publish(events: BatonEvent[], backlog: boolean): Promise<void> {
    try {
      await this.options.sink.publish(events, backlog ? { backlog } : {});
    } catch (err) {
      this.#log.error({ err, events: events.length }, "event sink failed");
    }
  }
}

async function listLogs(source: LogSource): Promise<string[]> {
  const entries = await readdir(source.dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((path) => belongsTo(source, path))
    .sort();
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}
