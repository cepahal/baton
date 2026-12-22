import { z } from "zod";
import { JsonValue } from "../event.js";
import { ToolResultContent } from "../transcript/records.js";
import {
  oneLine,
  summarizeToolCall,
  summarizeToolResult,
  type ToolCallInfo,
} from "../transcript/tool-format.js";
import { truncateBytes } from "../transcript/truncate.js";

export type CliStreamStep =
  | { type: "partial"; text: string }
  | {
      type: "event";
      kind: "thinking" | "tool_call" | "tool_result" | "system";
      text: string;
      meta: Record<string, JsonValue>;
    };

export type CliStreamBackend = "claude-code" | "codex";

const FULL_BYTES = 16_000;

const Input = z.record(z.string(), JsonValue);

const ClaudeBlock = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  thinking: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: Input.optional(),
  tool_use_id: z.string().optional(),
  content: ToolResultContent.optional(),
  is_error: z.boolean().optional(),
});

const ClaudeLine = z.looseObject({
  type: z.enum(["stream_event", "assistant", "user"]),
  parent_tool_use_id: z.string().nullish(),
  event: z
    .looseObject({
      type: z.string(),
      content_block: z.looseObject({ type: z.string() }).optional(),
      delta: z.looseObject({ type: z.string(), thinking: z.string().optional() }).optional(),
    })
    .optional(),
  message: z.looseObject({ content: z.union([z.string(), z.array(ClaudeBlock)]) }).optional(),
});

const CodexLine = z.looseObject({
  type: z.enum(["item.started", "item.completed"]),
  item: z.looseObject({
    id: z.string().optional(),
    type: z.string(),
    text: z.string().optional(),
    message: z.string().optional(),
    command: z.string().optional(),
    aggregated_output: z.string().optional(),
    exit_code: z.number().nullish(),
    server: z.string().optional(),
    tool: z.string().optional(),
    arguments: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z.looseObject({ message: z.string().optional() }).nullish(),
    changes: z.array(z.looseObject({ path: z.string() })).optional(),
    query: z.string().optional(),
  }),
});
type CodexItem = z.infer<typeof CodexLine>["item"];

const McpResult = z.looseObject({
  content: z.array(z.looseObject({ text: z.string().optional() })),
});

const Titled = z.looseObject({
  title: z.string().optional(),
  baton: z.looseObject({ title: z.string().optional() }).optional(),
});

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function step(
  kind: "thinking" | "tool_call" | "tool_result" | "system",
  text: string,
  meta: Record<string, JsonValue> = {},
): CliStreamStep {
  return { type: "event", kind, text, meta };
}

function mcpCall(server: string, tool: string, input: unknown): CliStreamStep {
  const titled = Titled.safeParse(input);
  const title = titled.success ? (titled.data.baton?.title ?? titled.data.title) : undefined;
  const json = JsonValue.safeParse(input);
  return step("tool_call", oneLine(`${server} · ${tool}${title ? ` · ${title}` : ""}`), {
    toolName: tool,
    ...(json.success ? { input: json.data } : {}),
  });
}

function toolResult(
  content: z.infer<typeof ToolResultContent> | undefined,
  call: ToolCallInfo | undefined,
  isError: boolean,
): CliStreamStep {
  const summary = summarizeToolResult(content, { call, isError });
  return step("tool_result", summary.summary, {
    isError,
    lines: summary.lines,
    full: truncateBytes(summary.full, FULL_BYTES),
  });
}

function shellCommand(command: string): string {
  return /\s-(?:Command|lc)\s+(['"])([\s\S]*)\1\s*$/.exec(command)?.[2] ?? command;
}

function codexCall(item: CodexItem): CliStreamStep | undefined {
  if (item.type === "command_execution") {
    const command = shellCommand(item.command ?? "");
    return step("tool_call", summarizeToolCall("Shell", { command }), {
      toolName: "Shell",
      input: { command },
    });
  }
  if (item.type === "mcp_tool_call") {
    return mcpCall(item.server ?? "mcp", item.tool ?? "tool", item.arguments);
  }
  return undefined;
}

function codexResult(item: CodexItem): CliStreamStep[] {
  if (item.type === "reasoning") return item.text?.trim() ? [step("thinking", item.text)] : [];
  if (item.type === "command_execution") {
    const command = shellCommand(item.command ?? "");
    const call = { name: "Shell", input: { command } };
    return [toolResult(item.aggregated_output, call, item.exit_code !== 0)];
  }
  if (item.type === "mcp_tool_call") {
    const parsed = McpResult.safeParse(item.result);
    const text = parsed.success ? parsed.data.content.map((c) => c.text ?? "").join("\n") : "";
    const call = { name: item.tool ?? "tool", input: {} };
    return [toolResult(item.error?.message ?? text, call, item.error != null)];
  }
  if (item.type === "file_change") {
    const paths = (item.changes ?? []).map((change) => change.path).join(", ");
    return [step("tool_call", oneLine(`Edit ${paths}`), { toolName: "Edit" })];
  }
  if (item.type === "web_search") {
    return [step("tool_call", oneLine(`WebSearch ${item.query ?? ""}`), { toolName: "WebSearch" })];
  }
  if (item.type === "error" && item.message) return [step("system", oneLine(item.message))];
  return [];
}

export function createCliStreamParser(backend: CliStreamBackend) {
  const calls = new Map<string, ToolCallInfo>();
  let thinking = "";
  let narration = "";

  function flushed(next: CliStreamStep[]): CliStreamStep[] {
    if (!narration || next.length === 0) return next;
    const said = step("system", oneLine(narration), { source: "narration", full: narration });
    narration = "";
    return [said, ...next];
  }

  function claude(raw: unknown): CliStreamStep[] {
    const parsed = ClaudeLine.safeParse(raw);
    if (!parsed.success || parsed.data.parent_tool_use_id) return [];
    const { type, event, message } = parsed.data;
    if (type === "stream_event") {
      if (event?.type === "content_block_start" && event.content_block?.type === "thinking") {
        thinking = "";
        return flushed([{ type: "partial", text: "" }]);
      }
      if (event?.delta?.type !== "thinking_delta" || !event.delta.thinking) return [];
      thinking += event.delta.thinking;
      return [{ type: "partial", text: thinking }];
    }
    if (!message || typeof message.content === "string") return [];
    return message.content.flatMap((block): CliStreamStep[] => {
      if (block.type === "thinking") {
        return block.thinking?.trim() ? flushed([step("thinking", block.thinking)]) : [];
      }
      if (block.type === "text") {
        narration = block.text?.trim() ?? "";
        return [];
      }
      if (block.type === "tool_use" && block.id && block.name) {
        const input = block.input ?? {};
        calls.set(block.id, { name: block.name, input });
        const mcp = /^mcp__(.+?)__(.+)$/.exec(block.name);
        return flushed([
          mcp
            ? mcpCall(mcp[1] ?? "mcp", mcp[2] ?? block.name, input)
            : step("tool_call", summarizeToolCall(block.name, input), {
                toolName: block.name,
                input,
              }),
        ]);
      }
      if (block.type === "tool_result" && block.tool_use_id) {
        return flushed([
          toolResult(block.content, calls.get(block.tool_use_id), block.is_error === true),
        ]);
      }
      return [];
    });
  }

  function codex(raw: unknown): CliStreamStep[] {
    const parsed = CodexLine.safeParse(raw);
    if (!parsed.success) return [];
    const { type, item } = parsed.data;
    if (item.type === "agent_message") {
      const earlier = narration;
      narration = item.text?.trim() ?? "";
      return earlier
        ? [step("system", oneLine(earlier), { source: "narration", full: earlier })]
        : [];
    }
    if (type === "item.started") {
      const call = codexCall(item);
      return call ? flushed([call]) : [];
    }
    return flushed(codexResult(item));
  }

  return {
    push(line: string): CliStreamStep[] {
      const raw = parseJson(line);
      return backend === "codex" ? codex(raw) : claude(raw);
    },
  };
}
