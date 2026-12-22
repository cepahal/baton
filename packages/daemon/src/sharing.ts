import { stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { type BatonEvent, maskEventSecrets, type RepoInfo } from "@baton/core";
import type { Logger } from "pino";
import { z } from "zod";
import { osDir, pathsFoldCase } from "./paths.js";
import type { EventSink, PublishOptions } from "./sink.js";
import { loadVersioned, saveVersioned, type VersionedSpec } from "./versioned-file.js";

export const Sharing = z.object({
  paused: z.boolean().default(false),
  repos: z.array(z.string().min(1)).default([]),
  folders: z.array(z.string().min(1)).default([]),
});
export type Sharing = z.infer<typeof Sharing>;

export const EMPTY_SHARING: Sharing = { paused: false, repos: [], folders: [] };

export const SHARING_FILE: VersionedSpec<Sharing> = {
  what: "sharing",
  version: 1,
  migrations: [(data) => data],
  parse: (data) => {
    const r = Sharing.safeParse(data);
    return r.success ? { value: r.data, dropped: 0 } : undefined;
  },
};

export async function readSharing(file: string, logger?: Logger): Promise<Sharing | undefined> {
  return loadVersioned(file, SHARING_FILE, logger);
}

export async function writeSharing(file: string, sharing: Sharing): Promise<void> {
  await saveVersioned(file, SHARING_FILE.version, sharing);
}

export function isInside(
  folder: string,
  dir: string,
  platform: NodeJS.Platform = process.platform,
  probe?: (dir: string) => boolean,
): boolean {
  const path = platform === "win32" ? win32 : posix;
  const folds = pathsFoldCase(platform, folder, probe);
  const fold = (p: string) => (folds ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(fold(folder), fold(dir));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isShared(
  sharing: Sharing,
  dir: string,
  repo: RepoInfo | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (sharing.paused || dir === "") return false;
  if (repo?.repoId && sharing.repos.includes(repo.repoId)) return true;
  return sharing.folders.some((f) => isInside(f, dir, platform));
}

export type SharingPolicyOptions = {
  file: string;
  repoOf: (dir: string) => Promise<RepoInfo>;
  logger: Logger;
  recheckMs?: number;
  now?: () => number;
  platform?: NodeJS.Platform;
};

export class SharingPolicy {
  #sharing: Sharing = EMPTY_SHARING;
  #mtimeMs: number | undefined;
  #checkedAt = Number.NEGATIVE_INFINITY;
  #loading: Promise<void> | undefined;
  #generation = 0;

  constructor(readonly options: SharingPolicyOptions) {}

  get generation(): number {
    return this.#generation;
  }

  async current(): Promise<Sharing> {
    const now = (this.options.now ?? Date.now)();
    if (now - this.#checkedAt >= (this.options.recheckMs ?? 1000)) {
      this.#checkedAt = now;
      this.#loading ??= this.#reload().finally(() => {
        this.#loading = undefined;
      });
    }
    if (this.#loading) await this.#loading;
    return this.#sharing;
  }

  async shared(rawDir: string): Promise<boolean> {
    const sharing = await this.current();
    if (sharing.paused || rawDir === "") return false;
    const platform = this.options.platform ?? process.platform;
    const dir = osDir(rawDir, platform);
    if (sharing.folders.some((f) => isInside(f, dir, platform))) return true;
    if (sharing.repos.length === 0) return false;
    const repo = await this.options.repoOf(dir).catch(() => undefined);
    return isShared(sharing, dir, repo, platform);
  }

  async #reload(): Promise<void> {
    const mtimeMs = await stat(this.options.file).then(
      (s) => s.mtimeMs,
      () => undefined,
    );
    if (mtimeMs === this.#mtimeMs) return;
    this.#mtimeMs = mtimeMs;
    this.#generation++;
    const prev = this.#sharing;
    try {
      this.#sharing = (await readSharing(this.options.file, this.options.logger)) ?? EMPTY_SHARING;
    } catch (err) {
      this.options.logger.error({ err }, "could not read the sharing file; sharing nothing");
      this.#sharing = { ...EMPTY_SHARING, paused: true };
    }
    if (prev.paused !== this.#sharing.paused) {
      this.options.logger.info(this.#sharing.paused ? "sharing paused" : "sharing resumed");
    }
  }
}

export class SharingSink implements EventSink {
  readonly #skipped = new Set<string>();
  readonly #sharedSessions = new Set<string>();
  #generation = -1;

  constructor(
    readonly inner: EventSink,
    readonly policy: SharingPolicy,
    readonly logger: Logger,
  ) {}

  async publish(events: readonly BatonEvent[], options: PublishOptions = {}): Promise<void> {
    if (events.length === 0) return;
    const sharing = await this.policy.current();
    if (sharing.paused) return;
    if (this.policy.generation !== this.#generation) {
      this.#generation = this.policy.generation;
      this.#sharedSessions.clear();
    }
    const dirs = new Map<string, boolean>();
    const kept: BatonEvent[] = [];
    for (const event of events) {
      if (!this.#sharedSessions.has(event.sessionId)) {
        const dir = event.projectPath;
        let ok = dirs.get(dir);
        if (ok === undefined) {
          ok = await this.policy.shared(dir);
          dirs.set(dir, ok);
        }
        if (!ok) {
          this.#logSkipped(dir);
          continue;
        }
        this.#sharedSessions.add(event.sessionId);
      }
      kept.push(maskEventSecrets(event));
    }
    if (kept.length === 0) return;
    const { repos: _repos, ...rest } = options;
    await this.inner.publish(kept, rest);
  }

  #logSkipped(dir: string): void {
    if (this.#skipped.has(dir)) return;
    this.#skipped.add(dir);
    this.logger.info(
      { dir },
      "not sharing sessions in this folder (run `baton share` there to share it)",
    );
  }
}
