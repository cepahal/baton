import type { SessionInfo } from "@baton/core";
import { useLocalHistory } from "../hooks/useLocalSessions.js";
import { SESSION_DRAG_TYPE } from "../lib/drag.js";
import { metaString } from "../lib/meta.js";

export function MySessions({
  sessions,
  selected,
  onSelect,
}: {
  sessions: SessionInfo[];
  selected: SessionInfo | undefined;
  onSelect(id: string): void;
}) {
  const feed = useLocalHistory(selected?.sessionId);
  const latest = feed?.history.at(-1);
  const model = latest ? metaString(latest, "model") : undefined;
  const status = latest ? metaString(latest, "status") : undefined;
  const category = latest ? metaString(latest, "category") : undefined;
  return (
    <main className="my-sessions" aria-label="My Sessions">
      {sessions.length === 0 ? (
        <p>No Santaro runs yet. Start a delegated task in Claude Desktop to see it here.</p>
      ) : (
        <>
          <ul className="my-session-list">
            {sessions.map((session) => (
              <li key={session.sessionId}>
                <button
                  type="button"
                  aria-pressed={session.sessionId === selected?.sessionId}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.setData(SESSION_DRAG_TYPE, session.sessionId);
                    event.dataTransfer.effectAllowed = "copy";
                  }}
                  onClick={() => onSelect(session.sessionId)}
                >
                  {session.projectName || "Santaro run"} · {session.sessionId.slice(8, 16)}
                </button>
              </li>
            ))}
          </ul>
          {selected && (
            <article className="my-session-detail">
              <h2>{selected.projectName || "Santaro run"}</h2>
              <p>
                {[model, category?.replaceAll("_", " "), status?.replaceAll("_", " ")]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <h3>Attempt history</h3>
              <ul>
                {feed?.history.map((event) => (
                  <li key={event.id}>{event.text}</li>
                ))}
              </ul>
              <h3>Latest output</h3>
              <pre>
                {feed?.output.map((event) => (
                  <span
                    key={event.id}
                    className={
                      metaString(event, "santaroKind") === "stderr" ? "session-stderr" : undefined
                    }
                  >
                    {event.text}
                  </span>
                ))}
              </pre>
            </article>
          )}
        </>
      )}
    </main>
  );
}
