import type { SessionInfo } from "@baton/core";

export type SessionGroup = {
  source: string | undefined;
  sessions: SessionInfo[];
};

export function groupBySource(sessions: readonly SessionInfo[]): SessionGroup[] {
  const groups = new Map<string | undefined, SessionGroup>();
  for (const session of sessions) {
    let group = groups.get(session.source);
    if (!group) {
      group = { source: session.source, sessions: [] };
      groups.set(session.source, group);
    }
    group.sessions.push(session);
  }
  return [...groups.values()];
}
