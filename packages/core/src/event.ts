import { z } from "zod";

export const BATON_EVENT_KINDS = [
  "session_start",
  "prompt",
  "reply",
  "thinking",
  "tool_call",
  "tool_result",
  "system",
] as const;

export const BatonEventKind = z.enum(BATON_EVENT_KINDS);
export type BatonEventKind = z.infer<typeof BatonEventKind>;

export const AGENT_IDS = ["claude-code", "codex", "cursor", "agy", "local"] as const;

export const AgentId = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof AgentId>;

export const JsonValue = z.json();
export type JsonValue = z.infer<typeof JsonValue>;

export const BatonEventMeta = z.record(z.string(), JsonValue);
export type BatonEventMeta = z.infer<typeof BatonEventMeta>;

export const BatonEvent = z.object({
  id: z.string().min(1),
  agent: AgentId.default("claude-code"),
  sessionId: z.string().min(1),
  projectPath: z.string(),
  ts: z.iso.datetime({ offset: true }),
  seq: z.number().int().nonnegative(),
  kind: BatonEventKind,
  text: z.string(),
  meta: BatonEventMeta.optional(),
});
export type BatonEvent = z.infer<typeof BatonEvent>;
