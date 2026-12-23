import type { SessionInfo } from "@baton/core";

const taskName = (ref: string) => ref.replace(/^santaro-(prompt|orchestrator):/, "");

export function headFinder(
  sessions: readonly SessionInfo[],
): (session: SessionInfo) => SessionInfo {
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  return (session) => {
    const seen = new Set<string>();
    let current = session;
    while (!seen.has(current.sessionId)) {
      seen.add(current.sessionId);
      const ref = current.santaro?.parentSessionId;
      const parent = ref ? (byId.get(ref) ?? byId.get(taskName(ref))) : undefined;
      if (!parent) break;
      current = parent;
    }
    return current;
  };
}

export function familyOf(sessionId: string, sessions: readonly SessionInfo[]): SessionInfo[] {
  const dropped = sessions.find((session) => session.sessionId === sessionId);
  if (!dropped) return [];
  const headOf = headFinder(sessions);
  const head = dropped.santaro?.role === "subagent" ? dropped : headOf(dropped);
  const members = new Set([head.sessionId]);
  const family = [head];
  for (let index = 0; index < family.length; index++) {
    const above = family[index]?.sessionId;
    for (const session of sessions) {
      const ref = session.santaro?.parentSessionId;
      if (!ref || members.has(session.sessionId)) continue;
      if (ref === above || taskName(ref) === above) {
        members.add(session.sessionId);
        family.push(session);
      }
    }
  }
  return family;
}
