import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, resolve, win32 } from "node:path";
import type {
  FastifyBaseLogger,
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from "fastify";
import { z } from "zod";
import { agentlinkHome, readService } from "./agentlink.js";
import { isDirectLoopback } from "./auth.js";
import type { LocalSessions } from "./local-sessions.js";
import type { ExecFile } from "./open-url.js";
import { graphProjects } from "./project-graph.js";
import { isInside } from "./sharing.js";

export const RevealBody = z.object({
  path: z.string().min(1).max(4096),
});

export type RevealKind = "file" | "dir";

const KeeganVaultInfo = z.object({
  vault: z.string().min(1).nullish(),
});

/** Pure command builder for revealing a file or folder in the OS file manager. */
export function revealCommand(
  target: string,
  kind: RevealKind,
  platform: NodeJS.Platform,
): { file: string; args: string[] } {
  if (platform === "darwin") {
    return kind === "file"
      ? { file: "open", args: ["-R", target] }
      : { file: "open", args: [target] };
  }
  if (platform === "win32") {
    return kind === "file"
      ? { file: "explorer.exe", args: [`/select,${target}`] }
      : { file: "explorer.exe", args: [target] };
  }
  const dirname = posix.dirname(target);
  return { file: "xdg-open", args: [kind === "file" ? dirname : target] };
}

/**
 * Whether the file manager was opened. `explorer.exe` exits 1 even when it opened the window, so
 * for it only a failure to run at all (spawn error, timeout, signal) counts; elsewhere any error does.
 */
export function revealSucceeded(error: Error | null, file: string): boolean {
  if (error === null) return true;
  if (file !== "explorer.exe") return false;
  const { code, killed, signal } = error as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: string | null;
  };
  // An exit status is a number; spawn failures carry a string code such as ENOENT.
  return typeof code === "number" && !killed && !signal;
}

/** Reveal an existing file or folder via execFile (never a shell string). */
export function revealPath(
  target: string,
  kind: RevealKind,
  options: { platform?: NodeJS.Platform; execFile?: ExecFile } = {},
): Promise<boolean> {
  const cmd = revealCommand(target, kind, options.platform ?? process.platform);
  const run: ExecFile = options.execFile ?? execFile;
  return new Promise((resolvePromise) => {
    try {
      run(cmd.file, cmd.args, { timeout: 15_000, windowsHide: true }, (error) =>
        resolvePromise(revealSucceeded(error, cmd.file)),
      );
    } catch {
      resolvePromise(false);
    }
  });
}

function knownRoots(catalog: LocalSessions, home: string): string[] {
  const roots = new Set<string>();
  const pathLib = process.platform === "win32" ? win32 : posix;
  for (const project of graphProjects(catalog.list(), home).projects) {
    if (pathLib.isAbsolute(project.root)) roots.add(project.root);
  }
  for (const session of catalog.list()) {
    if (pathLib.isAbsolute(session.projectPath)) roots.add(session.projectPath);
  }
  const keegan = readService("keegan", home);
  const vault = KeeganVaultInfo.safeParse(keegan?.info ?? {});
  if (vault.success && vault.data.vault && pathLib.isAbsolute(vault.data.vault)) {
    roots.add(vault.data.vault);
  }
  return [...roots];
}

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

export type RevealRouteOptions = {
  home?: string;
  platform?: NodeJS.Platform;
  execFile?: ExecFile;
};

/**
 * Registers `POST /local/reveal` (direct loopback only). Reveals a path only
 * when it lies inside a known project/vault root and exists on disk.
 */
export function registerRevealRoute<TLogger extends FastifyBaseLogger = FastifyBaseLogger>(
  app: FastifyInstance<
    RawServerDefault,
    RawRequestDefaultExpression,
    RawReplyDefaultExpression,
    TLogger
  >,
  catalog: LocalSessions,
  options: RevealRouteOptions = {},
): void {
  const home = options.home ?? agentlinkHome();
  const platform = options.platform ?? process.platform;
  app.post("/local/reveal", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const body = RevealBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "body must be { path: <string> }" });
    if (!isAbsolute(body.data.path)) {
      return reply.code(403).send({ error: "Path is outside known projects." });
    }
    const candidate = resolve(body.data.path);
    const roots = knownRoots(catalog, home);
    if (!roots.some((root) => isInside(root, candidate, platform))) {
      return reply.code(403).send({ error: "Path is outside known projects." });
    }

    let isDirectory: boolean;
    try {
      const stats = statSync(candidate);
      if (!stats.isFile() && !stats.isDirectory()) {
        return reply.code(400).send({ error: "Path must be a file or directory." });
      }
      isDirectory = stats.isDirectory();
    } catch {
      return reply.code(404).send({ error: "Path does not exist." });
    }

    const realCandidate = tryRealpath(candidate);
    if (!realCandidate) return reply.code(404).send({ error: "Path does not exist." });
    const realRoots = roots.map(tryRealpath).filter((r): r is string => r !== undefined);
    if (!realRoots.some((root) => isInside(root, realCandidate, platform))) {
      return reply.code(403).send({ error: "Path is outside known projects." });
    }

    const ok = await revealPath(realCandidate, isDirectory ? "dir" : "file", {
      platform,
      ...(options.execFile ? { execFile: options.execFile } : {}),
    });
    if (!ok) return reply.code(500).send({ error: "Could not reveal path." });
    return { ok: true };
  });
}
