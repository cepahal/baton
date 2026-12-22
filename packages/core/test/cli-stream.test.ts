import { describe, expect, it } from "vitest";
import { createCliStreamParser } from "../src/index.js";

const line = (value: unknown) => JSON.stringify(value);

describe("CLI stream parser", () => {
  it("streams Claude thinking, then its tool calls and results, but not the final answer", () => {
    const parser = createCliStreamParser("claude-code");
    const delta = (thinking: string) =>
      line({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking } },
      });
    const assistant = (block: unknown) =>
      line({ type: "assistant", message: { content: [block] } });

    expect(parser.push(delta("I need "))).toEqual([{ type: "partial", text: "I need " }]);
    expect(parser.push(delta("to route."))).toEqual([
      { type: "partial", text: "I need to route." },
    ]);
    expect(
      parser.push(assistant({ type: "thinking", thinking: "I need to route." })),
    ).toMatchObject([{ kind: "thinking", text: "I need to route." }]);
    expect(parser.push(assistant({ type: "text", text: "Routing it now." }))).toEqual([]);
    expect(
      parser.push(
        assistant({
          type: "tool_use",
          id: "t1",
          name: "mcp__santaro__route_task",
          input: { baton: { title: "Fix typo" } },
        }),
      ),
    ).toMatchObject([
      { kind: "system", meta: { source: "narration", full: "Routing it now." } },
      { kind: "tool_call", text: "santaro · route_task · Fix typo" },
    ]);
    expect(
      parser.push(
        line({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
        }),
      ),
    ).toMatchObject([{ kind: "tool_result", meta: { isError: false, full: "done" } }]);
    expect(parser.push(assistant({ type: "text", text: "All finished." }))).toEqual([]);
    expect(parser.push(line({ type: "result", result: "All finished." }))).toEqual([]);
  });

  it("reads Codex reasoning summaries, commands and MCP calls", () => {
    const parser = createCliStreamParser("codex");
    const item = (type: string, value: unknown) => line({ type, item: value });

    expect(
      parser.push(item("item.completed", { type: "reasoning", text: "**Planning**" })),
    ).toMatchObject([{ kind: "thinking", text: "**Planning**" }]);
    const command = `"C:\\\\powershell.exe" -Command 'echo ok'`;
    expect(parser.push(item("item.started", { type: "command_execution", command }))).toMatchObject(
      [{ kind: "tool_call", text: "Shell echo ok" }],
    );
    expect(
      parser.push(
        item("item.completed", {
          type: "command_execution",
          command,
          aggregated_output: "ok",
          exit_code: 0,
        }),
      ),
    ).toMatchObject([{ kind: "tool_result", meta: { isError: false } }]);
    expect(
      parser.push(
        item("item.started", { type: "mcp_tool_call", server: "santaro", tool: "wait_for_tasks" }),
      ),
    ).toMatchObject([{ kind: "tool_call", text: "santaro · wait_for_tasks" }]);
    expect(parser.push(item("item.completed", { type: "agent_message", text: "Done." }))).toEqual(
      [],
    );
  });

  it("never throws on input it does not know", () => {
    for (const backend of ["claude-code", "codex"] as const) {
      const parser = createCliStreamParser(backend);
      for (const bad of ["", "not json", "{}", "null", '{"type":"assistant","message":5}']) {
        expect(parser.push(bad)).toEqual([]);
      }
    }
  });
});
