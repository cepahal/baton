import { describe, expect, it } from "vitest";
import type { BatonEvent, JsonValue } from "../src/event.js";
import { fileVisits } from "../src/files/visits.js";

const call = (toolName: string, input: JsonValue): BatonEvent => ({
  id: "e1",
  agent: "claude-code",
  sessionId: "s1",
  projectPath: "/w",
  ts: "2026-11-01T12:00:00.000Z",
  seq: 1,
  kind: "tool_call",
  text: toolName,
  meta: { toolName, toolUseId: "t1", input },
});

describe("fileVisits", () => {
  it("reads and searches are visits, edits are changes", () => {
    expect(fileVisits(call("Read", { file_path: "/w/a.ts" }))).toEqual([
      { path: "/w/a.ts", kind: "read" },
    ]);
    expect(fileVisits(call("Grep", { pattern: "x", path: "/w/src" }))).toEqual([
      { path: "/w/src", kind: "read" },
    ]);
    expect(fileVisits(call("Edit", { file_path: "/w/a.ts", old_string: "x" }))).toEqual([
      { path: "/w/a.ts", kind: "change" },
    ]);
  });

  it("reads opencode's lowercase tools", () => {
    expect(fileVisits(call("read", { filePath: "/w/a.ts" }))).toEqual([
      { path: "/w/a.ts", kind: "read" },
    ]);
    expect(fileVisits(call("edit", { filePath: "/w/a.ts", oldString: "" }))).toEqual([
      { path: "/w/a.ts", kind: "change" },
    ]);
  });

  it("ignores tools without a path and non-tool events", () => {
    expect(fileVisits(call("Bash", { command: "ls" }))).toEqual([]);
    expect(fileVisits(call("Grep", { pattern: "x" }))).toEqual([]);
    expect(fileVisits({ ...call("Read", { file_path: "/w/a.ts" }), kind: "reply" })).toEqual([]);
  });
});
