import { describe, expect, it } from "vitest";
import { tokenSavings } from "../src/lib/token-savings.js";

describe("tokenSavings", () => {
  it("counts only what local models handled as saved", () => {
    expect(
      tokenSavings([
        { model: "claude", at: 1, tokens: 600 },
        { model: "codex", at: 1, tokens: 200 },
        { model: "ollama", at: 1, tokens: 150 },
        { model: "local", at: 2, tokens: 50 },
      ]),
    ).toEqual({ saved: 200, delegated: 1000, share: 0.2 });
    expect(tokenSavings([])).toEqual({ saved: 0, delegated: 0, share: 0 });
  });
});
