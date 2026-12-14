import type { SessionInfo } from "@baton/core";
import type { ReactNode } from "react";
import { useLocalHistory } from "../hooks/useLocalSessions.js";
import { isSantaro } from "../lib/canvas-model.js";
import { embedded } from "../lib/mcp-app.js";
import { metaString } from "../lib/meta.js";
import { AgentIcon } from "./AgentIcon.js";
import { Composer, useConversation } from "./Composer.js";
import { Feed } from "./feed/Feed.js";
import { LiveDot } from "./LiveDot.js";

const LIVE_MS = 2 * 60 * 1000;

/**
 * A local session's header and feed. Laid out like Team Sessions' FeedColumn,
 * so a delegated Santaro run reads the same before and after it is shared.
 */
export function MySessionDetails({
  session,
  actions,
  onClose,
}: {
  session: SessionInfo;
  actions: ReactNode;
  onClose(): void;
}) {
  const run = useConversation(session.sessionId);
  const feed = useLocalHistory(session.sessionId);
  const events = feed?.output ?? [];
  const latest = feed?.history.at(-1);
  const model = latest ? metaString(latest, "model") : undefined;
  const status = latest ? metaString(latest, "status") : undefined;
  const category = latest ? metaString(latest, "category") : undefined;
  const santaro = isSantaro(session);
  const live = santaro
    ? status === "running" || status === "queued"
    : Date.now() - Date.parse(session.lastActivity) < LIVE_MS;
  const title = session.santaro?.title ?? session.projectName ?? "Session";
  return (
    <section className="column" aria-label={`Session ${session.projectName}`}>
      <header className="column-head">
        <LiveDot live={live} />
        <AgentIcon agent={session.agent} />
        <div className="column-title">
          <h2>{run?.title || title || "Session"}</h2>
          <span className="column-sub" title={session.sessionId}>
            {[
              session.sessionId.replace(/^santaro(-orchestrator)?:/, "").slice(0, 8),
              `${events.length} events`,
              model,
              category?.replaceAll("_", " "),
              status?.replaceAll("_", " "),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
        <button type="button" className="icon-btn" aria-label="Close panel" onClick={onClose}>
          ✕
        </button>
      </header>
      {actions}
      <Feed events={events} />
      {!embedded && run && <Composer run={run} />}
    </section>
  );
}
