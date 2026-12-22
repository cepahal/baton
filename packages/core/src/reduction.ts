import { parseSession } from "./agents/adapter.js";
import { compactForLLM } from "./compact.js";
import type { AgentId, BatonEvent } from "./event.js";
import { utf8Length } from "./transcript/truncate.js";

export type ReductionReport = {
  rawBytes: number;
  rawLines: number;
  fullEvents: number;
  fullBytes: number;
  compactEvents: number;
  compactBytes: number;
  reduction: number;
  warnings: number;
};

const jsonlBytes = (events: BatonEvent[]): number =>
  events.reduce((n, e) => n + utf8Length(JSON.stringify(e)) + 1, 0);

export type ReductionOptions = {
  agent?: AgentId;
  originalBytes?: number;
};

export function measureReduction(raw: string, options: ReductionOptions = {}): ReductionReport {
  const { events, warnings } = parseSession(options.agent ?? "claude-code", raw);
  const compact = compactForLLM(events);
  const rawBytes = options.originalBytes ?? utf8Length(raw);
  const compactBytes = jsonlBytes(compact);
  return {
    rawBytes,
    rawLines: raw.split("\n").filter((l) => l.trim() !== "").length,
    fullEvents: events.length,
    fullBytes: jsonlBytes(events),
    compactEvents: compact.length,
    compactBytes,
    reduction: rawBytes === 0 ? 0 : 1 - compactBytes / rawBytes,
    warnings: warnings.length,
  };
}
