import type { SessionInfo } from "@baton/core";
import type { ReactNode } from "react";
import { useLocalHistory } from "../hooks/useLocalSessions.js";
import { isSantaro } from "../lib/canvas-model.js";
import { metaString } from "../lib/meta.js";
import { AgentIcon } from "./AgentIcon.js";
import { Feed } from "./feed/Feed.js";

export function MySessionDetails({
  session,
  actions,
  onClose,
}: {
  session: SessionInfo;
  actions: ReactNode;
  onClose(): void;
}) {
  const feed = useLocalHistory(session.sessionId);
  const latest = feed?.history.at(-1);
  const model = latest ? metaString(latest, "model") : undefined;
  const status = latest ? metaString(latest, "status") : undefined;
  const category = latest ? metaString(latest, "category") : undefined;
  const orchestration = session.santaro?.role === "orchestrator";
  return (
    <section className="column" aria-label={`Session ${session.projectName}`}>
      <header className="column-head">
        <AgentIcon agent={session.agent} />
        <div className="column-title">
          <h2>{session.projectName || "Session"}</h2>
        </div>
        <button type="button" className="icon-btn" aria-label="Close panel" onClick={onClose}>
          ✕
        </button>
      </header>
      {actions}
      {isSantaro(session) ? (
        <article className="my-session-detail">
          {(model || category || status) && (
            <p>
              {[model, category?.replaceAll("_", " "), status?.replaceAll("_", " ")]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          <h3>{orchestration ? "Delegated activity" : "Attempt history"}</h3>
          <ul>
            {feed?.history.map((event) => (
              <li key={event.id}>{event.text}</li>
            ))}
          </ul>
          {!orchestration && (
            <>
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
            </>
          )}
        </article>
      ) : (
        <Feed events={feed?.output ?? []} />
      )}
    </section>
  );
}
