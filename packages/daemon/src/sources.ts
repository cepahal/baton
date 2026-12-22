import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { AGENT_REGISTRY, type AgentId, parseRolloutName, type SourceKind } from "@baton/core";
import { livePath } from "./log-file.js";
import { fileKey } from "./paths.js";

export type LogSource = {
  readonly agent: AgentId;
  readonly kind: SourceKind;
  readonly dir: string;
  detect(path: string): boolean;
};

export type CursorSessionInfo = {
  sessionId: string;
  projectPath: string;
  parentSessionId?: string;
};

export function expandHome(root: string, home = homedir()): string {
  if (root === "~") return home;
  return /^~[\\/]/.test(root) ? join(home, root.slice(2)) : root;
}

export function defaultSourceDir(agent: AgentId, home = homedir()): string {
  const info = AGENT_REGISTRY.find((a) => a.id === agent);
  return expandHome(info?.defaultRoots()[0] ?? "~", home);
}

export function logSources(
  dirs: Partial<Record<AgentId, string>> = {},
  home = homedir(),
): LogSource[] {
  return AGENT_REGISTRY.map((agent) => ({
    agent: agent.id,
    kind: agent.source,
    dir: dirs[agent.id] ?? defaultSourceDir(agent.id, home),
    detect: (path: string) => agent.detect(path),
  }));
}

export function belongsTo(source: LogSource, path: string): boolean {
  const rel = relative(source.dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && source.detect(path);
}

export function sessionKey(source: LogSource, path: string): string {
  if (source.kind === "rollout-tail") {
    const name = parseRolloutName(path);
    if (name) return `${source.agent}:${name.threadId}`;
  }
  if (source.agent === "cursor") return `cursor:${cursorSessionInfo(source, path).sessionId}`;
  return logKey(path);
}

export function cursorSessionInfo(source: LogSource, path: string): CursorSessionInfo {
  const rel = relative(source.dir, path).replace(/\\/g, "/");
  const parts = rel.split("/").filter(Boolean);
  const transcriptIndex = parts.findIndex((part) => part.toLowerCase() === "agent-transcripts");
  const transcriptParts = transcriptIndex < 0 ? [] : parts.slice(transcriptIndex + 1);
  const leaf = transcriptParts.at(-1) ?? path.split(/[\\/]/).at(-1) ?? "cursor-session.jsonl";
  const sessionId = leaf.replace(/\.jsonl$/i, "") || "cursor-session";
  const parentSessionId =
    transcriptParts.length >= 3 && transcriptParts.at(-2)?.toLowerCase() === "subagents"
      ? transcriptParts.at(-3)
      : undefined;
  const projectSlug = transcriptIndex > 0 ? parts[transcriptIndex - 1] : parts[0];
  return {
    sessionId,
    projectPath: decodeCursorProjectSlug(projectSlug ?? ""),
    ...(parentSessionId ? { parentSessionId } : {}),
  };
}

export function decodeCursorProjectSlug(
  slug: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const drive = /^([a-z])-(.*)$/i.exec(slug);
    if (drive?.[1] && drive[2]) {
      const path = drive[2].replace(/-/g, "\\");
      return `${drive[1].toUpperCase()}:\\${path}`;
    }
  }
  return `/${slug.replace(/^-+/, "").replace(/-/g, "/")}`;
}

export const logKey = (path: string): string => fileKey(livePath(path));
