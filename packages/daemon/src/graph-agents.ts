import { relative, resolve, sep } from "node:path";
import {
  type BatonEvent,
  fileVisits,
  type GraphAgents,
  type SantaroClaims,
  type SessionInfo,
} from "@baton/core";

/** How long after its last event a session still counts as crawling the project. */
const ACTIVE_MS = 15 * 60_000;

const norm = (path: string) => {
  const p = resolve(path).replaceAll("\\", "/");
  return process.platform === "win32" ? p.toLowerCase() : p;
};

/** `path` relative to `root` with `/` separators, or undefined when it lies outside. */
export function inside(root: string, path: string): string | undefined {
  const rel = relative(norm(root), norm(path));
  if (rel.startsWith("..") || resolve(rel) === rel) return undefined;
  return rel.split(sep).join("/");
}

/**
 * Who is working in `root`: each Santaro task holding claims there (its reads are where it
 * sits, its write and intent claims what it means to change), and each recent local session
 * whose tool calls read or edited files there.
 */
export function graphAgents(
  root: string,
  sessions: readonly SessionInfo[],
  history: (id: string) => readonly BatonEvent[],
  claims: SantaroClaims | undefined,
  now = Date.now(),
): GraphAgents {
  const agents: GraphAgents["agents"] = [];
  const titles = new Map(sessions.map((s) => [s.sessionId, s]));
  const tasks = new Map<string, { visits: string[]; intends: string[]; isolated: boolean }>();
  for (const claim of claims?.claims ?? []) {
    const rel = inside(root, claim.path);
    if (rel === undefined) continue;
    const task = tasks.get(claim.task_id) ?? { visits: [], intends: [], isolated: false };
    task.isolated ||= claim.isolated;
    if (claim.mode === "read") task.visits.push(rel);
    else task.intends.push(rel);
    tasks.set(claim.task_id, task);
  }
  for (const [id, task] of tasks) {
    const session = titles.get(`santaro:${id}`);
    // A task's own session events show what it actually read, newest last.
    const seen = session ? crawl(root, history(session.sessionId)) : { visits: [], changes: [] };
    agents.push({
      id: `santaro:${id}`,
      label: session?.santaro?.title ?? `Task ${id.slice(0, 8)}`,
      agent: session?.agent ?? "santaro",
      source: "santaro",
      visits: [...task.visits, ...seen.visits].slice(-200),
      intends: [...new Set([...task.intends, ...seen.changes])].slice(0, 500),
      isolated: task.isolated,
    });
  }
  for (const s of sessions) {
    if (s.sessionId.startsWith("santaro") || tasks.has(s.sessionId.replace(/^santaro:/, "")))
      continue;
    if (now - Date.parse(s.lastActivity) > ACTIVE_MS) continue;
    const seen = crawl(root, history(s.sessionId));
    if (seen.visits.length === 0 && seen.changes.length === 0) continue;
    agents.push({
      id: s.sessionId,
      label: `${s.projectName} · ${s.sessionId.slice(0, 6)}`,
      agent: s.agent,
      source: "session",
      visits: seen.visits.slice(-200),
      intends: seen.changes.slice(0, 500),
      isolated: false,
    });
    if (agents.length >= 100) break;
  }
  return { agents: agents.slice(0, 100) };
}

function crawl(root: string, events: readonly BatonEvent[]) {
  const visits: string[] = [];
  const changes = new Set<string>();
  for (const event of events.slice(-600)) {
    for (const visit of fileVisits(event)) {
      const rel = inside(root, visit.path);
      if (rel === undefined || rel === "") continue;
      visits.push(rel);
      if (visit.kind === "change") changes.add(rel);
    }
  }
  return { visits, changes: [...changes] };
}
