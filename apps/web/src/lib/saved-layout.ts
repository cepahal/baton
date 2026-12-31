import { CanvasPositions } from "@baton/core";
import { z } from "zod";
import { DEFAULT_FLOW, FlowDirection } from "./flow.js";

export const LAYOUT_KEY = "baton.personal-layout";

export type Arrangement = { positions: CanvasPositions; pinned: ReadonlySet<string> };

export type SavedLayout = {
  flow: FlowDirection;
  arrangements: Record<FlowDirection, Arrangement>;
  hidden: string[];
  placed: string[];
  conversation: string;
};

const VERSION = 2;

const Sideways = z.object({
  positions: CanvasPositions.default({}),
  pinned: z.array(z.string()).default([]),
});

const Stored = z.object({
  version: z.number().default(1),
  flow: FlowDirection.catch(DEFAULT_FLOW),
  positions: CanvasPositions.default({}),
  pinned: z.array(z.string()).optional(),
  sideways: Sideways.default({ positions: {}, pinned: [] }),
  hidden: z.array(z.string()).default([]),
  placed: z.array(z.string()).default([]),
  conversation: z.string().default("all"),
});
type Stored = z.infer<typeof Stored>;

function topDown(stored: Stored): Arrangement {
  const pinned = new Set(stored.pinned ?? Object.keys(stored.positions));
  if (stored.version >= VERSION) return { positions: stored.positions, pinned };
  const byHand = Object.entries(stored.positions).filter(([key]) => pinned.has(key));
  return { positions: Object.fromEntries(byHand), pinned };
}

function parse(text: string | null | undefined): Stored {
  try {
    return Stored.parse(JSON.parse(text ?? "{}"));
  } catch {
    return Stored.parse({});
  }
}

export function readLayout(text: string | null | undefined): SavedLayout {
  const stored = parse(text);
  return {
    flow: stored.flow,
    arrangements: {
      "top-to-bottom": topDown(stored),
      "left-to-right": {
        positions: stored.sideways.positions,
        pinned: new Set(stored.sideways.pinned),
      },
    },
    hidden: stored.hidden,
    placed: stored.placed,
    conversation: stored.conversation,
  };
}

export function writeLayout(layout: SavedLayout): string {
  const down = layout.arrangements["top-to-bottom"];
  const right = layout.arrangements["left-to-right"];
  return JSON.stringify({
    version: VERSION,
    flow: layout.flow,
    positions: down.positions,
    pinned: [...down.pinned],
    sideways: { positions: right.positions, pinned: [...right.pinned] },
    hidden: layout.hidden,
    placed: layout.placed,
    conversation: layout.conversation,
  });
}
