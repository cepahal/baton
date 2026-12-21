import { z } from "zod";
import { mcpDrafts, patchDrafts, shellDrafts } from "../codex/tool-format.js";
import { type Draft, meta, systemDraft } from "../draft.js";
import { JsonValue } from "../event.js";
import { createTranscriptParser } from "../transcript/parser.js";
import { oneLine, summarizeText } from "../transcript/tool-format.js";

/**
 * Santaro runs a delegated task through a CLI in print mode and saves the CLI's
 * stdout. This turns those streams into the same drafts the session-log
 * adapters produce, so a delegated run reads like any other session. See
 * "Santaro streams" in docs/spec.md.
 */

/**
 * The CLIs Santaro delegates to (opencode runs a local model such as Qwen3.6
 * 35B-A3B), plus its own local command runner.
 */
export const SANTARO_MODELS = ["codex", "agy", "claude", "opencode", "local", "ollama"] as const;
export const SantaroModel = z.enum(SANTARO_MODELS);
export type SantaroModel = z.infer<typeof SantaroModel>;

export type SantaroStreamParser = {
  /** One stdout line → drafts. Never throws. */
  parseLine(line: string): Draft[];
  /** Drafts held back while a reply streams in, emitted when the run ends. */
  flush(): Draft[];
};

const Obj = z.record(z.string(), z.unknown());
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const obj = (v: unknown): Record<string, unknown> | undefined => {
  const parsed = Obj.safeParse(v);
  return parsed.success ? parsed.data : undefined;
};
const json = (v: unknown): JsonValue => {
  const parsed = JsonValue.safeParse(v);
  return parsed.success ? parsed.data : null;
};

function parseJson(line: string): Record<string, unknown> | undefined {
  if (!line.trim().startsWith("{")) return undefined;
  try {
    return obj(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** Claude Code `--output-format stream-json`: transcript records without session fields. */
function claudeParser(): SantaroStreamParser {
  const transcript = createTranscriptParser();
  let n = 0;
  return {
    parseLine(line) {
      const record = parseJson(line);
      if (!record) return [];
      const type = str(record.type);
      if (type === "system") {
        const subtype = str(record.subtype);
        if (subtype === "init") {
          const model = str(record.model);
          const mode = str(record.permissionMode);
          return [
            systemDraft(
              ["Claude Code started", model, mode && `permission mode ${mode}`]
                .filter(Boolean)
                .join(" · "),
              { source: "santaro_init" },
            ),
          ];
        }
        if (subtype === "permission_denied") {
          const message = str(record.message) ?? "A tool call was denied";
          return [systemDraft(`Permission denied: ${message}`, { source: "permission_denied" })];
        }
        return [];
      }
      if (type === "result") {
        if (record.is_error === true) {
          const text = str(record.result) ?? "Claude Code reported an error";
          return [systemDraft(text, { source: "error" })];
        }
        return [];
      }
      if (type !== "user" && type !== "assistant") return [];
      // Fill in the fields the session log has and the stream leaves out.
      const events = transcript.parseLine(
        JSON.stringify({
          ...record,
          uuid: str(record.uuid) ?? `stream-${n++}`,
          sessionId: "santaro",
          timestamp: "1970-01-01T00:00:00.000Z",
        }),
      );
      return events
        .filter((event) => event.kind !== "session_start")
        .map((event) => ({
          kind: event.kind,
          text: event.text,
          ...(event.meta ? { meta: event.meta } : {}),
        }));
    },
    flush: () => [],
  };
}

/** `codex exec --json`: thread/turn/item events. */
function codexParser(cwd: string | undefined): SantaroStreamParser {
  return {
    parseLine(line) {
      const record = parseJson(line);
      if (!record) return [];
      const type = str(record.type);
      if (type === "error" || type === "turn.failed") {
        const error = obj(record.error);
        const message = str(record.message) ?? str(error?.message) ?? "Codex reported an error";
        return [systemDraft(message, { source: "error" })];
      }
      if (type !== "item.completed") return [];
      const item = obj(record.item);
      if (!item) return [];
      const id = str(item.id) ?? "item";
      switch (str(item.type)) {
        case "agent_message": {
          const text = str(item.text) ?? "";
          return text.trim() ? [{ kind: "reply", text }] : [];
        }
        case "reasoning": {
          const text = str(item.text) ?? "";
          return text.trim() ? [{ kind: "thinking", text }] : [];
        }
        case "command_execution": {
          const command = str(item.command) ?? "";
          return shellDrafts({
            type: "CommandExecution",
            id,
            command,
            status: str(item.status),
            aggregated_output: str(item.aggregated_output),
            exit_code: num(item.exit_code) ?? null,
          });
        }
        case "file_change": {
          const changes: Record<string, JsonValue> = {};
          if (Array.isArray(item.changes)) {
            for (const change of item.changes) {
              const c = obj(change);
              const path = str(c?.path);
              if (path) changes[path] = str(c?.kind) ?? "update";
            }
          }
          return patchDrafts({ type: "FileChange", id, changes, status: str(item.status) }, cwd);
        }
        case "mcp_tool_call": {
          const result = obj(item.result);
          return mcpDrafts({
            type: "McpToolCall",
            id,
            server: str(item.server) ?? "mcp",
            tool: str(item.tool) ?? "tool",
            arguments: json(item.arguments),
            status: str(item.status),
            result: result
              ? {
                  content: Array.isArray(result.content)
                    ? result.content.flatMap((part) => {
                        const p = obj(part);
                        const type = str(p?.type);
                        return type
                          ? [{ type, ...(str(p?.text) ? { text: str(p?.text) } : {}) }]
                          : [];
                      })
                    : [],
                }
              : undefined,
            ...(item.error !== undefined && item.error !== null ? { error: json(item.error) } : {}),
          });
        }
        case "web_search": {
          const query = str(item.query) || str(obj(item.action)?.query) || "";
          const results = Array.isArray(item.results) ? item.results.length : 0;
          return [
            {
              kind: "tool_call",
              text: oneLine(`WebSearch ${query}`),
              meta: { toolName: "WebSearch", toolUseId: id, input: { query } },
            },
            {
              kind: "tool_result",
              text: oneLine(`WebSearch → ${results} result${results === 1 ? "" : "s"}`),
              meta: { toolName: "WebSearch", toolUseId: id, isError: false, lines: results },
            },
          ];
        }
        case "todo_list": {
          const items = Array.isArray(item.items) ? item.items : [];
          const text = items
            .map((entry) => {
              const e = obj(entry);
              return `${e?.completed === true ? "[x]" : "[ ]"} ${str(e?.text) ?? ""}`;
            })
            .join("\n");
          return text ? [systemDraft(`Plan\n${text}`, { source: "todo_list" })] : [];
        }
        default:
          return [];
      }
    },
    flush: () => [],
  };
}

/** Antigravity `--output-format stream-json`: step updates and a final result. */
function agyParser(): SantaroStreamParser {
  const replies = new Map<number, string>();
  let replied = false;
  const finishReply = (step: number): Draft[] => {
    const text = replies.get(step);
    replies.delete(step);
    if (!text?.trim()) return [];
    replied = true;
    return [{ kind: "reply", text }];
  };
  const flush = (): Draft[] => [...replies.keys()].sort((a, b) => a - b).flatMap(finishReply);
  return {
    parseLine(line) {
      const record = parseJson(line);
      if (!record) return [];
      const event = str(record.event);
      if (event === "result") {
        const result = obj(record.result);
        const drafts = flush();
        const response = str(result?.response) ?? "";
        if (!replied && response.trim()) drafts.push({ kind: "reply", text: response });
        const status = str(result?.status);
        if (status && status !== "SUCCESS") {
          const error = str(result?.error) ?? str(result?.message) ?? status;
          drafts.push(systemDraft(`Antigravity: ${error}`, { source: "error" }));
        }
        const denied = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
        if (denied.length > 0) {
          const names = denied
            .map((d) => str(obj(d)?.display_name) ?? str(obj(d)?.action) ?? "action")
            .join(", ");
          drafts.push(systemDraft(`Permission denied: ${names}`, { source: "permission_denied" }));
        }
        return drafts;
      }
      if (event === "error") {
        return [systemDraft(str(record.message) ?? JSON.stringify(record), { source: "error" })];
      }
      if (event !== "step_update") return [];
      const step = obj(record.step_update);
      if (!step) return [];
      const index = num(step.step_index) ?? -1;
      const state = str(step.state);
      const type = str(step.step_type);
      if (type === "agent_response" || type === "agent_thinking") {
        const delta = str(step.text_delta);
        if (delta) replies.set(index, (replies.get(index) ?? "") + delta);
        if (state === "DONE" || state === "ERROR") {
          if (type === "agent_thinking") {
            const text = replies.get(index);
            replies.delete(index);
            return text?.trim() ? [{ kind: "thinking", text }] : [];
          }
          return finishReply(index);
        }
        return [];
      }
      if (type === "tool" && (state === "DONE" || state === "ERROR")) {
        const info = obj(step.tool_info);
        const name = str(step.tool_name) ?? str(info?.name) ?? "tool";
        const params = obj(info?.parameters) ?? {};
        const input: Record<string, JsonValue> = {};
        for (const [k, v] of Object.entries(params)) input[k] = json(v);
        const target =
          str(params.CommandLine) ??
          str(params.TargetFile) ??
          str(params.AbsolutePath) ??
          str(params.Url) ??
          str(params.Query) ??
          "";
        const error = str(obj(info?.error)?.message);
        const toolUseId = `step-${index}`;
        const head = oneLine(target ? `${name} ${target}` : name);
        return [
          { kind: "tool_call", text: head, meta: { toolName: name, toolUseId, input } },
          {
            kind: "tool_result",
            text: oneLine(
              state === "ERROR"
                ? `${head} → error: ${summarizeText(error ?? "failed")}`
                : `${head} → ok`,
            ),
            meta: meta({
              toolUseId,
              toolName: name,
              isError: state === "ERROR",
              lines: error ? error.split(/\r?\n/).length : 0,
              full: error,
            }),
          },
        ];
      }
      return [];
    },
    flush,
  };
}

/** opencode `run --format json`: text, reasoning and tool_use parts, one record each. */
function opencodeParser(): SantaroStreamParser {
  return {
    parseLine(line) {
      const record = parseJson(line);
      if (!record) return [];
      const part = obj(record.part);
      switch (str(record.type)) {
        case "text": {
          const text = str(part?.text) ?? "";
          return text.trim() ? [{ kind: "reply", text }] : [];
        }
        case "reasoning": {
          const text = str(part?.text) ?? "";
          return text.trim() ? [{ kind: "thinking", text }] : [];
        }
        case "tool_use": {
          const name = str(part?.tool) ?? "tool";
          const toolUseId = str(part?.callID) ?? str(part?.id) ?? "tool";
          const state = obj(part?.state);
          const params = obj(state?.input) ?? {};
          const input: Record<string, JsonValue> = {};
          for (const [k, v] of Object.entries(params)) input[k] = json(v);
          const target =
            str(params.command) ??
            str(params.filePath) ??
            str(params.path) ??
            str(params.pattern) ??
            str(params.url) ??
            "";
          const failed = str(state?.status) === "error";
          const output = str(state?.output) ?? str(state?.error) ?? "";
          const head = oneLine(target ? `${name} ${target}` : name);
          return [
            { kind: "tool_call", text: head, meta: { toolName: name, toolUseId, input } },
            {
              kind: "tool_result",
              text: oneLine(
                failed ? `${head} → error: ${summarizeText(output || "failed")}` : `${head} → ok`,
              ),
              meta: meta({
                toolUseId,
                toolName: name,
                isError: failed,
                lines: output ? output.split(/\r?\n/).length : 0,
                full: output,
              }),
            },
          ];
        }
        case "error": {
          const error = obj(record.error);
          const message =
            str(obj(error?.data)?.message) ?? str(error?.message) ?? JSON.stringify(record.error);
          return [systemDraft(`opencode: ${message}`, { source: "error" })];
        }
        default:
          return [];
      }
    },
    flush: () => [],
  };
}

/** Santaro's `run_local`: command, command_result, refused, and message records. */
function localParser(): SantaroStreamParser {
  const commands = new Map<string, string>();
  return {
    parseLine(line) {
      const record = parseJson(line);
      if (!record) return [];
      const id = str(record.id) ?? "command";
      switch (str(record.type)) {
        case "command": {
          const command = str(record.command) ?? "";
          commands.set(id, command);
          const background = record.background === true;
          return [
            {
              kind: "tool_call",
              text: oneLine(`${background ? "Start" : "Shell"} ${command}`),
              meta: { toolName: "Shell", toolUseId: id, input: { command, background } },
            },
          ];
        }
        case "command_result": {
          const command = commands.get(id) ?? "";
          if (record.background === true) {
            const output = str(record.output) ?? "";
            return [
              {
                kind: "tool_result",
                text: oneLine(`Start ${command} → running (pid ${num(record.pid) ?? "?"})`),
                meta: meta({
                  toolUseId: id,
                  toolName: "Shell",
                  isError: false,
                  lines: output.split(/\r?\n/).length,
                  full: output,
                }),
              },
            ];
          }
          const code = num(record.exit_code);
          const [, result] = shellDrafts({
            type: "CommandExecution",
            id,
            command,
            status: record.timed_out === true ? "timed_out" : "completed",
            aggregated_output: str(record.output) ?? "",
            exit_code: code ?? null,
          });
          return [result];
        }
        case "refused": {
          const reason = str(record.reason) ?? "refused";
          return [
            {
              kind: "tool_result",
              text: oneLine(`Shell ${commands.get(id) ?? ""} → refused: ${reason}`),
              meta: { toolUseId: id, toolName: "Shell", isError: true, lines: 0 },
            },
          ];
        }
        case "message": {
          const text = str(record.text) ?? "";
          return text.trim() ? [{ kind: "reply", text }] : [];
        }
        default:
          return [];
      }
    },
    flush: () => [],
  };
}

/** Santaro's direct Ollama editor emits tool actions and a final result. */
function ollamaParser(): SantaroStreamParser {
  return {
    parseLine(line) {
      const record = parseJson(line);
      if (!record) return [];
      const type = str(record.type);
      if (type === "tool") {
        const action = str(record.action) ?? "Tool";
        const path = str(record.path) ?? "";
        return [
          {
            kind: "tool_call",
            text: oneLine(`${action} ${path}`),
            meta: { toolName: action, input: { action, path } },
          },
        ];
      }
      if (type === "result") {
        const result = str(record.result) ?? "";
        return result.trim() ? [{ kind: "reply", text: result }] : [];
      }
      if (type === "error")
        return [systemDraft(str(record.message) ?? "Local model failed.", { source: "santaro" })];
      return [];
    },
    flush: () => [],
  };
}

/** A fresh parser for one attempt's stdout. */
export function createSantaroStreamParser(
  model: SantaroModel,
  options: { cwd?: string | undefined } = {},
): SantaroStreamParser {
  switch (model) {
    case "claude":
      return claudeParser();
    case "codex":
      return codexParser(options.cwd);
    case "agy":
      return agyParser();
    case "opencode":
      return opencodeParser();
    case "local":
      return localParser();
    case "ollama":
      return ollamaParser();
  }
}
