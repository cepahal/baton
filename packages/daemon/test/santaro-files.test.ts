import { describe, expect, it } from "vitest";
import { SantaroFiles } from "../src/santaro-files.js";

describe("Santaro file collaboration evidence", () => {
  it("reads completed Codex writes split across output chunks", () => {
    const parser = new SantaroFiles();
    const record = JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", status: "completed", changes: [{ path: "api.ts" }] },
    });
    expect(parser.read(record.slice(0, 12))).toEqual([]);
    expect(parser.read(`${record.slice(12)}\n`)).toEqual(["api.ts"]);
  });

  it("only links successful Claude edits and completed agy writes", () => {
    const parser = new SantaroFiles();
    const send = (value: object) => parser.read(`${JSON.stringify(value)}\n`);
    expect(
      send({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "a", name: "Write", input: { file_path: "src/App.tsx" } },
            { type: "tool_use", id: "b", name: "Edit", input: { file_path: "README.md" } },
          ],
        },
      }),
    ).toEqual([]);
    expect(
      send({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "a" },
            { type: "tool_result", tool_use_id: "b", is_error: true },
          ],
        },
      }),
    ).toEqual(["src/App.tsx"]);
    expect(
      send({
        event: "step_update",
        step_update: {
          state: "DONE",
          tool_name: "write_to_file",
          tool_info: { parameters: { TargetFile: "theme.css" } },
        },
      }),
    ).toEqual(["theme.css"]);
  });
});
