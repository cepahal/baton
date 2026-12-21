import { describe, expect, it } from "vitest";
import { createSantaroStreamParser, type SantaroModel } from "../src/index.js";

const parse = (model: SantaroModel, lines: unknown[]) => {
  const parser = createSantaroStreamParser(model, { cwd: "/work/app" });
  const drafts = lines.flatMap((line) =>
    parser.parseLine(typeof line === "string" ? line : JSON.stringify(line)),
  );
  return [...drafts, ...parser.flush()];
};

describe("Santaro stream parser", () => {
  it("reads Claude Code stream-json like a transcript", () => {
    const drafts = parse("claude", [
      {
        type: "system",
        subtype: "init",
        model: "claude-sonnet-5-5",
        permissionMode: "acceptEdits",
      },
      {
        type: "assistant",
        uuid: "a1",
        message: {
          model: "claude-sonnet-5-5",
          content: [
            { type: "text", text: "Checking the services." },
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "docker compose ps" } },
          ],
        },
      },
      {
        type: "system",
        subtype: "permission_denied",
        tool_name: "PowerShell",
        message: "The following part requires approval: docker compose ps",
      },
      {
        type: "user",
        uuid: "u1",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "denied" }],
        },
      },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
      { type: "result", is_error: false, result: "Done" },
      "not json",
    ]);
    expect(drafts.map((d) => d.kind)).toEqual([
      "system",
      "reply",
      "tool_call",
      "system",
      "tool_result",
    ]);
    expect(drafts[0]?.text).toContain("permission mode acceptEdits");
    expect(drafts[2]?.text).toContain("docker compose ps");
    expect(drafts[3]?.text).toContain("Permission denied");
    expect(drafts[4]?.meta?.isError).toBe(true);
  });

  it("reads codex exec --json items", () => {
    const drafts = parse("codex", [
      { type: "thread.started", thread_id: "x" },
      {
        type: "item.completed",
        item: { id: "item_0", type: "agent_message", text: "I'll build it." },
      },
      {
        type: "item.completed",
        item: {
          id: "item_1",
          type: "command_execution",
          command: "powershell.exe -Command 'npm test'",
          aggregated_output: "ok 1\nok 2\n",
          exit_code: 0,
          status: "completed",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "item_2",
          type: "file_change",
          changes: [{ path: "/work/app/server.js", kind: "add" }],
          status: "completed",
        },
      },
      { type: "turn.failed", error: { message: "You hit your spend cap." } },
    ]);
    expect(drafts.map((d) => d.kind)).toEqual([
      "reply",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "system",
    ]);
    expect(drafts[2]?.text).toContain("exit 0, 2 lines");
    expect(drafts[3]?.text).toContain("server.js");
    expect(drafts[5]?.text).toContain("spend cap");
  });

  it("joins agy reply deltas and reports tool steps and denials", () => {
    const step = (s: Record<string, unknown>) => ({ event: "step_update", step_update: s });
    const drafts = parse("agy", [
      step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello " }),
      step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "there" }),
      step({ step_index: 1, state: "DONE", step_type: "agent_response" }),
      step({
        step_index: 2,
        state: "ERROR",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "docker compose ps" },
          error: { message: "user denied permission to run command" },
        },
      }),
      {
        event: "result",
        result: {
          status: "SUCCESS",
          response: "Hello there",
          denied_actions: [{ action: "command", display_name: "Bash" }],
        },
      },
    ]);
    expect(drafts.map((d) => d.kind)).toEqual(["reply", "tool_call", "tool_result", "system"]);
    expect(drafts[0]?.text).toBe("Hello there");
    expect(drafts[2]?.meta?.isError).toBe(true);
    expect(drafts[3]?.text).toContain("Permission denied: Bash");
  });

  it("emits an agy reply that never finished streaming", () => {
    const drafts = parse("agy", [
      {
        event: "step_update",
        step_update: {
          step_index: 4,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "partial",
        },
      },
    ]);
    expect(drafts).toEqual([{ kind: "reply", text: "partial" }]);
  });

  it("reads the local runner's records", () => {
    const drafts = parse("local", [
      { type: "command", id: "c1", command: "npm test", background: false },
      { type: "command_result", id: "c1", exit_code: 1, output: "1 failing" },
      { type: "command", id: "c2", command: "git push", background: false },
      { type: "refused", id: "c2", command: "git push", reason: "not allowed" },
      { type: "message", text: "Tests fail: 1 failing." },
    ]);
    expect(drafts.map((d) => d.kind)).toEqual([
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "reply",
    ]);
    expect(drafts[1]?.meta?.isError).toBe(true);
    expect(drafts[3]?.text).toContain("refused");
  });

  it("reads a direct Ollama worker's tool and result records", () => {
    const drafts = parse("ollama", [
      { type: "model", name: "qwen3.5:4b" },
      { type: "tool", action: "read_file", path: "package.json" },
      { type: "result", result: "Found build and test scripts." },
    ]);
    expect(drafts.map((draft) => draft.kind)).toEqual(["tool_call", "reply"]);
    expect(drafts[0]?.text).toContain("read_file package.json");
    expect(drafts[1]?.text).toBe("Found build and test scripts.");
  });

  it("reads opencode run --format json parts", () => {
    const drafts = parse("opencode", [
      { type: "step_start", part: { type: "step-start" } },
      {
        type: "tool_use",
        part: {
          tool: "write",
          callID: "call_1",
          state: {
            status: "completed",
            input: { content: "hi from qwen", filePath: "/work/app/hello.txt" },
            output: "Wrote file successfully.",
          },
        },
      },
      { type: "step_finish", part: { tokens: { total: 13204, input: 13121, output: 83 } } },
      { type: "text", part: { messageID: "m2", text: "SANTARO_STATUS: COMPLETE" } },
      { type: "error", error: { name: "APIError", data: { message: "model not loaded" } } },
      "not json",
    ]);
    expect(drafts.map((d) => d.kind)).toEqual(["tool_call", "tool_result", "reply", "system"]);
    expect(drafts[0]?.text).toBe("write /work/app/hello.txt");
    expect(drafts[1]?.meta?.isError).toBe(false);
    expect(drafts[3]?.text).toContain("model not loaded");
  });
});
