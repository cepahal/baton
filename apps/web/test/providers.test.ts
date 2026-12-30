import type { AgentChoiceData } from "@baton/core";
import { describe, expect, it } from "vitest";
import { groupByProvider } from "../src/lib/providers.js";

function c(id: string, backend: string, local = false): AgentChoiceData {
  return { id, backend, label: id, local, available: true } as unknown as AgentChoiceData;
}

describe("groupByProvider", () => {
  it("groups in fixed order and hides empty providers", () => {
    const groups = groupByProvider([
      c("a", "mystery"),
      c("b", "cursor"),
      c("c", "claude-code"),
      c("d", "codex"),
      c("e", "x", true),
      c("f", "ollama"),
    ]);
    expect(groups.map((g) => g.label)).toEqual([
      "Claude",
      "OpenAI",
      "Other Providers",
      "Local Models",
    ]);
    expect(groups[2]?.choices.map((x) => x.id)).toEqual(["a", "b"]);
    expect(groups[3]?.choices.map((x) => x.id)).toEqual(["e", "f"]);
  });
  it("omits providers with no choices", () => {
    expect(groupByProvider([c("d", "codex")]).map((g) => g.id)).toEqual(["openai"]);
    expect(groupByProvider([])).toEqual([]);
  });
});
