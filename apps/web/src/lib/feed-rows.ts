import type { BatonEvent } from "@baton/core";
import { metaBool, metaString } from "./meta.js";

export type FeedRow =
  | { type: "event"; key: string; event: BatonEvent }
  | {
      type: "sidechain";
      key: string;
      agentId: string | undefined;
      events: BatonEvent[];
    }
  | { type: "work"; key: string; events: BatonEvent[]; endedAt: string | undefined };

export function buildFeedRows(events: readonly BatonEvent[]): FeedRow[] {
  const rows: FeedRow[] = [];
  for (const event of events) {
    const last = rows.at(-1);
    if (metaBool(event, "activity")) {
      if (last?.type === "work" && last.endedAt === undefined) last.events.push(event);
      else {
        const key = `work:${event.id}`;
        rows.push({ type: "work", key, events: [event], endedAt: undefined });
      }
      continue;
    }
    if (last?.type === "work") last.endedAt = event.ts;
    if (!metaBool(event, "sidechain")) {
      rows.push({ type: "event", key: event.id, event });
      continue;
    }
    const agentId = metaString(event, "agentId");
    const prev = rows.at(-1);
    if (prev?.type === "sidechain" && prev.agentId === agentId) {
      prev.events.push(event);
    } else {
      rows.push({ type: "sidechain", key: `sidechain:${event.id}`, agentId, events: [event] });
    }
  }
  return rows;
}
