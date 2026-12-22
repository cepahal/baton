import type { BatonEvent } from "@baton/core";
import { useState } from "react";
import { useNow } from "../../hooks/useNow.js";
import { metaString } from "../../lib/meta.js";
import { formatDuration } from "../../lib/time.js";
import { useConversation } from "../Composer.js";
import { Caret, EventCard } from "../events/EventCard.js";
import { Markdown } from "../events/Markdown.js";

type Props = { events: readonly BatonEvent[]; endedAt: string | undefined };

export function WorkGroup({ events, endedAt }: Props) {
  const run = useConversation(events[0]?.sessionId ?? "");
  const working = endedAt === undefined && run?.state === "running";
  const [open, setOpen] = useState(false);
  const now = useNow(working ? 1000 : 60_000);
  const startedAt = Date.parse(events[0]?.ts ?? "");
  const last = endedAt ?? events.at(-1)?.ts ?? "";
  const duration = formatDuration((working ? now : Date.parse(last)) - startedAt);
  const thought = working ? run?.activity?.text : undefined;
  const expanded = working || open;
  return (
    <section className={`ev work${working ? " is-working" : ""}`}>
      <button
        type="button"
        className="ev-toggle work-head"
        aria-expanded={expanded}
        disabled={working}
        onClick={() => setOpen((o) => !o)}
      >
        {working ? <span className="work-dot" aria-hidden /> : <Caret open={open} />}
        {working ? (
          <>
            <span className="work-pulse">{thought === undefined ? "Working…" : "Thinking…"}</span>
            <span>{duration}</span>
          </>
        ) : (
          <span>Worked for {duration}</span>
        )}
      </button>
      {expanded && (
        <div className="work-body">
          {events.map((event) => (
            <Step key={event.id} event={event} />
          ))}
          {thought ? <p className="work-thought">{thought}</p> : null}
        </div>
      )}
    </section>
  );
}

function Step({ event }: { event: BatonEvent }) {
  if (event.kind === "thinking") {
    return (
      <div className="work-thought">
        <Markdown text={event.text} />
      </div>
    );
  }
  if (metaString(event, "source") === "narration") {
    return <Markdown text={metaString(event, "full") ?? event.text} />;
  }
  return <EventCard event={event} />;
}
