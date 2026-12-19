import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { type GitExec, gitExec } from "./git-exec.js";

/**
 * Admin-hosted shared workspace, git style (docs/shared-compute-mvp.md):
 * one machine is the admin and owns the real files. Followers pull a git
 * bundle of a repo into a local mirror, run each task in its own worktree at
 * the pulled commit, and push the result back as a patch. The admin applies
 * it on a `baton/remote-<task>` branch; nobody edits the admin's tree directly.
 */

/** Bundles above this are refused rather than shipped over the tailnet. */
export const MAX_BUNDLE_BYTES = 150 * 1024 * 1024;
export const MAX_PATCH_BYTES = 32 * 1024 * 1024;
const PULL_REF = "refs/baton/pull";
const ADMIN_REF = "refs/baton/admin";
const IDENTITY = ["-c", "user.name=Baton", "-c", "user.email=baton@localhost"];

export const remoteBranch = (taskId: string) => `baton/remote-${taskId}`;

async function must(git: GitExec, cwd: string, args: string[], what: string) {
  const result = await git(cwd, args, { maxBuffer: 256 * 1024 * 1024 });
  if (result.code !== 0)
    throw new Error(`${what}: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout.trim();
}

function inside(root: string, path: string) {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
}

/** Validates a workspace-relative path without touching the disk. */
export function relativeWorkspacePath(path: string): string {
  const clean = path.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean.split("/").some((part) => part === ".." || part === "" || part === "."))
    throw new Error("Use a folder path relative to the shared workspace, without '..'.");
  if (/^[a-zA-Z]:/.test(clean)) throw new Error("Use a relative workspace path.");
  return clean;
}

export type Pulled = { repo: string; commit: string; bundle: string };

/**
 * Admin side: the commit a follower should work from, as a base64 git bundle.
 * Includes uncommitted changes to tracked files (`git stash create`), so a
 * follower sees what the admin sees, without touching the admin's tree.
 */
export async function bundleForPull(
  root: string,
  path: string,
  have: string | undefined,
  git: GitExec = gitExec,
): Promise<Pulled> {
  const dir = join(root, relativeWorkspacePath(path));
  const top = await must(git, dir, ["rev-parse", "--show-toplevel"], "Not a git repository");
  if (!inside(root, top)) throw new Error("That folder's repository is outside the workspace.");
  const repo = relative(resolve(root), resolve(top)).replaceAll("\\", "/");
  const stash = (await git(top, ["stash", "create"])).stdout.trim();
  const commit = stash || (await must(git, top, ["rev-parse", "HEAD"], "The repository is empty"));
  await must(git, top, ["update-ref", PULL_REF, commit], "Could not mark the pull commit");
  const tmp = await mkdtemp(join(tmpdir(), "baton-pull-"));
  try {
    const file = join(tmp, "pull.bundle");
    const known =
      have &&
      /^[0-9a-f]{40,64}$/.test(have) &&
      (await git(top, ["cat-file", "-e", have])).code === 0;
    const range = known && have !== commit ? [PULL_REF, `^${have}`] : [PULL_REF];
    let made = await git(top, ["bundle", "create", file, ...range]);
    if (made.code !== 0 && range.length > 1)
      made = await git(top, ["bundle", "create", file, PULL_REF]);
    if (made.code !== 0) throw new Error(`Could not bundle the repository: ${made.stderr.trim()}`);
    const bytes = await readFile(file);
    if (bytes.byteLength > MAX_BUNDLE_BYTES)
      throw new Error("The repository is too large to pull over shared compute.");
    return { repo, commit, bundle: bytes.toString("base64") };
  } finally {
    await git(top, ["update-ref", "-d", PULL_REF]);
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Follower side: the mirror's last pulled commit, offered to the admin as `have`. */
export async function mirrorHead(
  mirrorRoot: string,
  repo: string,
  git: GitExec = gitExec,
): Promise<string | undefined> {
  const result = await git(join(mirrorRoot, repo || "."), ["rev-parse", "--verify", ADMIN_REF]);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/** Follower side: fetches a pulled bundle into the mirror and checks out a task worktree. */
export async function checkoutPulled(
  mirrorRoot: string,
  pulled: Pulled,
  taskId: string,
  git: GitExec = gitExec,
): Promise<string> {
  const repo = pulled.repo ? relativeWorkspacePath(pulled.repo) : "";
  const mirror = join(mirrorRoot, repo);
  await mkdir(mirror, { recursive: true });
  if (
    (await git(mirror, ["rev-parse", "--git-dir"])).code !== 0 ||
    !(await isRepoRoot(mirror, git))
  )
    await must(git, mirror, ["init", "-q"], "Could not create the mirror");
  const tmp = await mkdtemp(join(tmpdir(), "baton-pull-"));
  try {
    const file = join(tmp, "pull.bundle");
    await writeFile(file, Buffer.from(pulled.bundle, "base64"));
    await must(git, mirror, ["fetch", "-q", file, `+${PULL_REF}:${ADMIN_REF}`], "Could not fetch");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  const tree = join(mirrorRoot, ".baton-tasks", taskId);
  await git(mirror, ["worktree", "remove", "--force", tree]);
  await must(
    git,
    mirror,
    ["worktree", "add", "--detach", "-f", tree, pulled.commit],
    "Could not create the task worktree",
  );
  return tree;
}

async function isRepoRoot(dir: string, git: GitExec) {
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  return top.code === 0 && resolve(top.stdout.trim()) === resolve(dir);
}

/** Follower side: everything the task changed since `base`, as a binary-safe patch. */
export async function taskPatch(tree: string, base: string, git: GitExec = gitExec) {
  await must(git, tree, ["add", "-A"], "Could not stage the task's changes");
  const patch = (
    await git(tree, ["diff", "--cached", "--binary", base], { maxBuffer: MAX_PATCH_BYTES })
  ).stdout;
  if (Buffer.byteLength(patch) > MAX_PATCH_BYTES)
    throw new Error("The task's changes are too large to send back.");
  return patch;
}

export async function removeTaskTree(
  mirrorRoot: string,
  repo: string,
  taskId: string,
  git = gitExec,
) {
  const tree = join(mirrorRoot, ".baton-tasks", taskId);
  await git(join(mirrorRoot, repo || "."), ["worktree", "remove", "--force", tree]);
  await rm(tree, { recursive: true, force: true });
}

/**
 * Admin side: applies a follower's patch onto a new branch from `base`, in a
 * temporary worktree. The admin's own checkout is never modified.
 */
export async function applyPushed(
  root: string,
  repo: string,
  base: string,
  patch: string,
  taskId: string,
  message: string,
  git: GitExec = gitExec,
): Promise<{ branch: string; commit: string } | { branch: undefined; reason: string }> {
  const top = join(root, repo ? relativeWorkspacePath(repo) : "");
  if (!(await isRepoRoot(top, git))) return { branch: undefined, reason: "Unknown repository." };
  if (!/^[0-9a-f]{40,64}$/.test(base)) return { branch: undefined, reason: "Invalid base commit." };
  if (!patch.trim()) return { branch: undefined, reason: "The task made no changes." };
  const branch = remoteBranch(taskId);
  const tmp = await mkdtemp(join(tmpdir(), "baton-push-"));
  const tree = join(tmp, "tree");
  try {
    const added = await git(top, ["worktree", "add", "-q", "-b", branch, tree, base]);
    if (added.code !== 0) return { branch: undefined, reason: added.stderr.trim() };
    const file = join(tmp, "task.patch");
    await writeFile(file, patch);
    const applied = await git(tree, ["apply", "--index", "--whitespace=nowarn", file]);
    if (applied.code !== 0) {
      await git(top, ["worktree", "remove", "--force", tree]);
      await git(top, ["branch", "-D", branch]);
      return { branch: undefined, reason: `Patch did not apply: ${applied.stderr.trim()}` };
    }
    await must(git, tree, [...IDENTITY, "commit", "-q", "-m", message], "Could not commit");
    const commit = await must(git, tree, ["rev-parse", "HEAD"], "Could not read the commit");
    return { branch, commit };
  } finally {
    await git(top, ["worktree", "remove", "--force", tree]);
    await rm(tmp, { recursive: true, force: true });
  }
}
