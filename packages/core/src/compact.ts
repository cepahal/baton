import type { BatonEvent } from "./event.js";
import { keepChars, truncateBytes } from "./transcript/truncate.js";

export const COMPACT_THINKING_MAX = 500;

export const COMPACT_REPLY_MAX = 1000;

export const COMPACT_TEXT_MAX_BYTES = 4096;

export type CompactOptions = {
  thinking?: "drop" | "truncate";
};

function withoutMeta(e: BatonEvent, key: string): BatonEvent {
  const { meta, ...base } = e;
  if (!meta) return base;
  const { [key]: _dropped, ...rest } = meta;
  return Object.keys(rest).length > 0 ? { ...base, meta: rest } : base;
}

export function compactForLLM(
  events: readonly BatonEvent[],
  options: CompactOptions = {},
): BatonEvent[] {
  const thinking = options.thinking ?? "drop";
  const out: BatonEvent[] = [];

  for (const e of events) {
    if (e.meta?.sidechain === true) continue;

    switch (e.kind) {
      case "system":
        break;
      case "thinking":
        if (thinking === "truncate") {
          out.push({ ...e, text: keepChars(e.text, COMPACT_THINKING_MAX) });
        }
        break;
      case "reply":
        out.push({ ...e, text: keepChars(e.text, COMPACT_REPLY_MAX) });
        break;
      case "tool_result":
        out.push(withoutMeta(e, "full"));
        break;
      case "tool_call":
        out.push(withoutMeta(e, "input"));
        break;
      default:
        out.push(e);
    }
  }
  return out.map((e) => {
    const text = truncateBytes(e.text, COMPACT_TEXT_MAX_BYTES);
    return text === e.text ? e : { ...e, text };
  });
}
