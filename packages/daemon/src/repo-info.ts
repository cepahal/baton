import { execFile } from "node:child_process";
import { normalizeRemoteUrl, type RepoInfo } from "@baton/core";
import { osDir } from "./paths.js";

export type GitRunner = (cwd: string, args: readonly string[]) => Promise<string | undefined>;

export const runGit: GitRunner = (cwd, args) =>
  new Promise((resolve) => {
    execFile("git", [...args], { cwd, timeout: 5_000, windowsHide: true }, (err, stdout) => {
      resolve(err ? undefined : stdout.trim());
    });
  });

export const NOT_A_REPO: RepoInfo = { repoId: null, branch: null, relativeCwd: null };

export async function lookupRepo(dir: string, run: GitRunner = runGit): Promise<RepoInfo> {
  const git: GitRunner = async (cwd, args) => (await run(cwd, args))?.trim();
  const root = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (!root) return NOT_A_REPO;
  const [branch, remotes, roots, prefix] = await Promise.all([
    git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(dir, ["remote"]),
    git(dir, ["rev-list", "--max-parents=0", "HEAD"]),
    git(dir, ["rev-parse", "--show-prefix"]),
  ]);
  let repoId: string | null = null;
  const names = (remotes ?? "").split(/\r?\n/).filter((r) => r !== "");
  const remote = names.includes("origin") ? "origin" : names[0];
  if (remote !== undefined) {
    const url = await git(dir, ["remote", "get-url", remote]);
    repoId = url ? normalizeRemoteUrl(url) : null;
  }
  if (repoId === null) {
    repoId =
      (roots ?? "")
        .split(/\r?\n/)
        .filter((r) => /^[0-9a-f]{7,64}$/.test(r))
        .sort()[0] ?? null;
  }
  const relativeCwd = prefix === undefined ? null : prefix.replace(/\/+$/, "");
  return { repoId, branch: branch || null, relativeCwd };
}

export type RepoResolverOptions = {
  git?: GitRunner;
  ttlMs?: number;
  now?: () => number;
};

export class RepoResolver {
  readonly #cache = new Map<string, { at: number; info: Promise<RepoInfo>; settled?: RepoInfo }>();
  readonly #git: GitRunner;
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(options: RepoResolverOptions = {}) {
    this.#git = options.git ?? runGit;
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#now = options.now ?? Date.now;
  }

  resolve(dir: string): Promise<RepoInfo> {
    const hit = this.#cache.get(dir);
    if (hit && this.fresh(dir)) return hit.info;
    const entry: { at: number; info: Promise<RepoInfo>; settled?: RepoInfo } = {
      at: this.#now(),
      info: lookupRepo(osDir(dir), this.#git).catch(() => NOT_A_REPO),
    };
    if (hit?.settled) entry.settled = hit.settled;
    void entry.info.then((info) => {
      entry.settled = info;
    });
    this.#cache.set(dir, entry);
    return entry.info;
  }

  cached(dir: string): RepoInfo | undefined {
    return this.#cache.get(dir)?.settled;
  }

  fresh(dir: string): boolean {
    const hit = this.#cache.get(dir);
    return hit !== undefined && this.#now() - hit.at < this.#ttlMs;
  }
}
