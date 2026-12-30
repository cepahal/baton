import { describe, expect, it } from "vitest";
import { findPinned, MODEL_HOME } from "./pinned.mjs";

const found = (path, text) => findPinned(path, text).map((hit) => hit.text);

describe("findPinned", () => {
  it.each([
    ['const a = "codex:gpt-6.1-sol";', ["gpt-6.1-sol"]],
    ['const a = "claude-opus-5-5";', ["claude-opus-5-5"]],
    ['const a = "ollama/qwen3.5:4b";', ["qwen3.5:4b"]],
    ['const a = "Qwen 3.5 4B";', ["Qwen 3.5"]],
    ['const a = "gemini-3.1-pro";', ["gemini-3.1-pro"]],
  ])("finds the model name in %s", (text, expected) => {
    expect(found("a.ts", text)).toEqual(expected);
  });

  it.each([
    "C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex_26.1209.1.0_x64__abc\\\\codex.exe",
    "$env:LOCALAPPDATA\\Programs\\cursor\\app-1.2.3\\Cursor.exe",
    "/opt/homebrew/Cellar/node/22.1.0/bin/node",
  ])("finds the versioned app path in %s", (text) => {
    expect(findPinned("a.ps1", text).map((hit) => hit.kind)).toEqual(["versioned app path"]);
  });

  it.each([
    'const a = "claude-code"; const b = ["sonnet", "opus"];',
    'const a = "http://127.0.0.1:7777/report";',
    "$env:windir/Microsoft.NET/Framework64/v4.0.30319/csc.exe",
    "https://api.nuget.org/v3-flatcontainer/pkg/1.0.3537.50/pkg.1.0.3537.50.nupkg",
  ])("leaves %s alone", (text) => {
    expect(found("a.ts", text)).toEqual([]);
  });

  it("allows model names in the defaults file and in tests, but app paths only in tests", () => {
    expect(found(MODEL_HOME, '"gpt-6.1-sol"')).toEqual([]);
    expect(found("packages/core/test/a.test.ts", '"gpt-6.1-sol"')).toEqual([]);
    expect(found(MODEL_HOME, '"app-1.2.3"')).toEqual(["app-1.2.3"]);
  });
});
