import { z } from "zod";
import { JsonValue } from "../event.js";

export const TextBlock = z.looseObject({ type: z.literal("text"), text: z.string() });
export type TextBlock = z.infer<typeof TextBlock>;

export const ThinkingBlock = z.looseObject({
  type: z.literal("thinking"),
  thinking: z.string().optional(),
});

export const ToolUseBlock = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), JsonValue).catch({}),
});
export type ToolUseBlock = z.infer<typeof ToolUseBlock>;

export const ToolResultContent = z.union([
  z.string(),
  z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
]);
export type ToolResultContent = z.infer<typeof ToolResultContent>;

export const ToolResultBlock = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: ToolResultContent.optional(),
  is_error: z.boolean().optional(),
});
export type ToolResultBlock = z.infer<typeof ToolResultBlock>;

export const ContentBlock = z.looseObject({ type: z.string() });
export type ContentBlock = z.infer<typeof ContentBlock>;

const RecordBase = {
  uuid: z.string().min(1),
  sessionId: z.string().min(1),
  timestamp: z.iso.datetime({ offset: true }),
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
  version: z.string().optional(),
  isSidechain: z.boolean().optional(),
  agentId: z.string().optional(),
};

export const UserRecord = z.looseObject({
  ...RecordBase,
  type: z.literal("user"),
  isMeta: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  message: z.looseObject({
    content: z.union([z.string(), z.array(ContentBlock)]),
  }),
});
export type UserRecord = z.infer<typeof UserRecord>;

export const AssistantRecord = z.looseObject({
  ...RecordBase,
  type: z.literal("assistant"),
  message: z.looseObject({
    model: z.string().optional(),
    content: z.array(ContentBlock),
  }),
});
export type AssistantRecord = z.infer<typeof AssistantRecord>;

export const SystemRecord = z.looseObject({
  ...RecordBase,
  type: z.literal("system"),
  subtype: z.string().optional(),
  level: z.string().optional(),
  content: z.string().optional(),
});
export type SystemRecord = z.infer<typeof SystemRecord>;

export const HANDLED_RECORD_TYPES = ["user", "assistant", "system"] as const;

export const IGNORED_RECORD_TYPES = [
  "attachment",
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "queue-operation",
  "cost-state",
  "file-history-snapshot",
  "file-history-delta",
  "last-prompt",
  "ai-title",
  "custom-title",
  "agent-name",
  "summary",
  "mode",
  "permission-mode",
  "atis-latch",
  "tools-used",
] as const;
