import type { Handoff, HandoffMessage } from "@baton/core";
import { useCallback, useEffect, useState } from "react";
import { fetchHandoffs, mergeHandoffs } from "../lib/handoff-api.js";
import { embedded } from "../lib/mcp-app.js";

export type Handoffs = {
  handoffs: Handoff[];
  onMessage(message: HandoffMessage): void;
  added(handoff: Handoff): void;
};

export function useHandoffs(live: boolean): Handoffs {
  const [handoffs, setHandoffs] = useState<Handoff[]>([]);

  useEffect(() => {
    if (!live || embedded) return;
    const abort = new AbortController();
    fetchHandoffs(abort.signal).then(
      (list) => setHandoffs((cur) => list.reduce(mergeHandoffs, cur)),
      () => undefined,
    );
    return () => abort.abort();
  }, [live]);

  const onMessage = useCallback((message: HandoffMessage) => {
    setHandoffs((cur) => mergeHandoffs(cur, message.handoff));
  }, []);
  const added = useCallback((handoff: Handoff) => {
    setHandoffs((cur) => mergeHandoffs(cur, handoff));
  }, []);
  return { handoffs, onMessage, added };
}
