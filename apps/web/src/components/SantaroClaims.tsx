import type { SantaroClaims as Claims, SessionInfo } from "@baton/core";

const MODE_LABELS = { write: "Editing", read: "Reading", intent: "Plans to touch" } as const;
const EVENT_LABELS: Record<string, string> = {
  "claim.granted": "claimed",
  "claim.released": "released its claims",
  "claim.expired": "lost its claims (no heartbeat)",
  "claim.waiting": "is waiting",
  "claim.intent_overlap": "overlaps another run's plan",
  "workspace.created": "started in an isolated worktree",
  "patch.submitted": "submitted changes",
  "integration.waiting": "is waiting to merge",
  "integration.completed": "merged its changes",
  "integration.rejected": "had its changes discarded",
  "conflict.detected": "hit a merge conflict",
};
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** The last path segments, enough to recognize a file without the full path. */
function shortPath(path: string): string {
  const parts = path.split("/");
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : path;
}

/**
 * Santaro's file claims: which delegated runs hold which files, and how
 * overlapping runs are isolated and merged. A view over Santaro's registry,
 * never a lock of its own.
 */
export function SantaroClaims({
  claims,
  sessions,
}: {
  claims?: Claims | undefined;
  sessions: readonly SessionInfo[];
}) {
  const titles = new Map(
    sessions.map((s) => [s.sessionId.replace(/^santaro:/, ""), s.santaro?.title ?? s.projectName]),
  );
  const name = (task: string) => titles.get(task) ?? task.slice(0, 8);
  const byTask = new Map<string, Claims["claims"]>();
  for (const claim of claims?.claims ?? []) {
    byTask.set(claim.task_id, [...(byTask.get(claim.task_id) ?? []), claim]);
  }
  // Events come newest first: a conflict counts until a later merge or discard settles it.
  const settled = new Set<string>();
  const conflicts: Claims["events"] = [];
  for (const e of claims?.events ?? []) {
    if (e.event === "integration.completed" || e.event === "integration.rejected") {
      settled.add(e.task_id);
    } else if (e.event === "conflict.detected" && !settled.has(e.task_id)) {
      conflicts.push(e);
      settled.add(e.task_id);
    }
  }
  return (
    <section className="usage-panel claims-panel" aria-label="Santaro file claims">
      <div className="usage-heading">
        <h2>File claims</h2>
        <span>
          {claims
            ? `${byTask.size} run${byTask.size === 1 ? "" : "s"} holding files · overlapping writers work in isolated worktrees`
            : "Santaro is offline or too old to report claims"}
        </span>
      </div>
      {conflicts.length > 0 && (
        <p className="claims-conflict" role="status">
          ⚠ {conflicts.length} merge conflict{conflicts.length === 1 ? "" : "s"} waiting: ask the
          orchestrator to settle {conflicts.length === 1 ? "it" : "them"} with integrate_task.
        </p>
      )}
      {byTask.size > 0 ? (
        <ul className="claims-list">
          {[...byTask].map(([task, held]) => (
            <li key={task} className="claims-run">
              <strong>{name(task)}</strong>
              {held.some((c) => c.isolated) && (
                <span className="claims-tag">isolated worktree</span>
              )}
              <ul className="claims-paths">
                {held.map((c) => (
                  <li
                    key={`${c.mode}:${c.path}`}
                    className={`claims-path claims-mode-${c.mode}`}
                    title={c.path}
                  >
                    <span className="claims-mode">{MODE_LABELS[c.mode]}</span> {shortPath(c.path)}
                    <small> · lease {Math.max(0, c.expires - (claims?.now ?? c.expires))}s</small>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      ) : (
        claims && <p className="usage-chart-empty">No run holds any files right now</p>
      )}
      {(claims?.events.length ?? 0) > 0 && (
        <details className="claims-events">
          <summary>Recent claim activity</summary>
          <ol className="claims-event-list">
            {claims?.events.slice(0, 40).map((e) => (
              <li
                key={e.id}
                className="claims-event"
                title={[e.paths.join("\n"), e.detail].filter(Boolean).join("\n")}
              >
                <time>{time.format(e.at * 1000)}</time> {name(e.task_id)}{" "}
                {EVENT_LABELS[e.event] ?? e.event}
                {e.paths[0] ? ` · ${shortPath(e.paths[0])}` : ""}
                {e.paths.length > 1 ? ` +${e.paths.length - 1}` : ""}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
