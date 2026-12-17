import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentPreferenceStore,
  agentCommand,
  buildAgentChoices,
  commandOnPath,
} from "../src/agent-catalog.js";

describe("installed agent catalog", () => {
  it("detects a CLI from PATH without invoking it", () => {
    const directory = mkdtempSync(join(tmpdir(), "baton-agent-path-"));
    const executable = join(directory, process.platform === "win32" ? "codex.EXE" : "codex");
    writeFileSync(executable, "stub");
    const env = {
      PATH: directory,
      ...(process.platform === "win32" ? { PATHEXT: ".EXE;.CMD" } : {}),
    };
    expect(commandOnPath("codex", env)).toBe(true);
    expect(commandOnPath("claude", env)).toBe(false);
  });

  it("lists supported installed agents, model efforts, and local models", () => {
    const choices = buildAgentChoices(
      ["claude", "codex", "agent", "amp", "opencode"],
      ["qwen3.5:4b"],
    );
    expect(choices.map((choice) => choice.id)).toEqual([
      "claude-code:haiku",
      "claude-code:sonnet",
      "claude-code:opus",
      "codex:default",
      "cursor:default",
      "amp:default",
      "opencode:default",
      "opencode:ollama/qwen3.5:4b",
    ]);
    expect(choices.find((choice) => choice.id === "claude-code:haiku")?.efforts).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(choices.find((choice) => choice.id === "claude-code:opus")?.efforts).toContain("max");
    expect(choices.find((choice) => choice.id === "codex:default")?.efforts).toContain("xhigh");
    expect(choices.at(-1)).toMatchObject({ local: true, canOrchestrate: true });
    expect(buildAgentChoices(["codex"]).map((choice) => choice.id)).toEqual(["codex:default"]);
    const antigravity = buildAgentChoices(["agy"])[0];
    expect(antigravity).toMatchObject({
      id: "antigravity:default",
      backend: "antigravity",
      canOrchestrate: true,
    });
    expect(antigravity?.efforts).toContain("xhigh");
    expect(antigravity?.efforts).toContain("max");
    expect(antigravity?.classification).toBe("unknown");
    expect(
      buildAgentChoices(["claude"], [], { "claude-code:sonnet": "non-open" }).find(
        (choice) => choice.id === "claude-code:sonnet",
      )?.classification,
    ).toBe("non-open");
    expect(agentCommand("antigravity", { BATON_ANTIGRAVITY_BINARY: "custom-agy" })).toBe(
      "custom-agy",
    );
    expect(buildAgentChoices(["ollama"], ["qwen3.5:4b"])[0]).toMatchObject({
      id: "ollama:qwen3.5:4b",
      local: true,
      canOrchestrate: false,
    });
  });

  it("keeps the orchestrator inside the selected set and auto-selects new installs", () => {
    const directory = mkdtempSync(join(tmpdir(), "baton-agent-preferences-"));
    const file = join(directory, "agents.json");
    const store = new AgentPreferenceStore(file);
    const first = buildAgentChoices(["claude", "codex"]);
    const initial = store.catalog(first);
    expect(initial.selected).toEqual(first.map((choice) => choice.id));
    expect(initial.orchestrator).toBe("claude-code:sonnet");

    const selected = ["claude-code:haiku", "codex:default"];
    const updated = store.update({ selected, orchestrator: "codex:default" }, first);
    expect(updated.selected).toEqual(selected);
    expect(updated.orchestrator).toBe("codex:default");
    const withNewInstall = buildAgentChoices(["claude", "codex", "amp"]);
    const refreshed = new AgentPreferenceStore(file).catalog(withNewInstall);
    expect(refreshed.selected).toEqual([...selected, "amp:default"]);
    expect(store.update({ selected: ["claude-code:haiku"] }, first).orchestrator).toBe(
      "claude-code:haiku",
    );
    expect(() => store.update({ selected, orchestrator: "claude-code:opus" }, first)).toThrow(
      "The orchestrator must be one of the selected agents.",
    );
  });
});
