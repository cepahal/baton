import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentChoice } from "@baton/core";
import { describe, expect, it } from "vitest";
import {
  AgentPreferenceStore,
  agentCommand,
  buildAgentChoices,
  commandOnPath,
  conversationChoice,
  runsAlone,
} from "../src/agent-catalog.js";
import { listed } from "./santaro-listing.js";

describe("installed agent catalog", () => {
  it("detects a CLI from PATH without invoking it", () => {
    const directory = mkdtempSync(join(tmpdir(), "baton-agent-path-"));
    const executable = join(directory, process.platform === "win32" ? "codex.EXE" : "codex");
    writeFileSync(executable, "stub");
    if (process.platform === "win32") {
      for (const helper of ["codex-code-mode-host.exe", "codex-command-runner.exe"]) {
        writeFileSync(join(directory, helper), "stub");
      }
    }
    const env = {
      PATH: directory,
      ...(process.platform === "win32" ? { PATHEXT: ".EXE;.CMD" } : {}),
    };
    expect(commandOnPath("codex", env)).toBe(true);
    expect(commandOnPath("claude", env)).toBe(false);
  });

  it("offers exactly what Santaro lists", () => {
    const choices = buildAgentChoices(
      listed({ claude: true, codex: ["gpt-6.1-sol"], agy: true, ollama: ["qwen3.5:4b"] }),
    );
    expect(choices.map((choice) => choice.id)).toEqual([
      "claude-code:haiku",
      "claude-code:sonnet",
      "claude-code:opus",
      "codex:gpt-6.1-sol",
      "antigravity:default",
      "ollama:qwen3.5:4b",
    ]);
    expect(choices.find((choice) => choice.id === "claude-code:opus")?.efforts).toContain("max");
    const antigravity = choices.find((choice) => choice.backend === "antigravity");
    expect(antigravity?.model).toBeUndefined();
    expect(antigravity?.efforts).toEqual(["default"]);
    expect(buildAgentChoices(listed())).toEqual([]);
    expect(
      buildAgentChoices(listed({ claude: true }), { "claude-code:sonnet": "non-open" }).find(
        (choice) => choice.id === "claude-code:sonnet",
      )?.classification,
    ).toBe("non-open");
    expect(agentCommand("antigravity", { BATON_ANTIGRAVITY_BINARY: "custom-agy" })).toBe(
      "custom-agy",
    );
  });

  it("runs a local model on Ollama itself, alone or as a worker but never as orchestrator", () => {
    const [local] = buildAgentChoices(listed({ ollama: ["qwen3.5:4b"] }));
    expect(local).toMatchObject({
      backend: "ollama",
      model: "ollama/qwen3.5:4b",
      local: true,
      canOrchestrate: false,
    });
    expect(local && runsAlone(local)).toBe(true);
  });

  it("continues a conversation started on a configured-model entry without pinning a model", () => {
    const choices = buildAgentChoices(listed({ codex: ["gpt-6.1-sol"], ollama: ["qwen3.5:4b"] }));
    const resumed = conversationChoice(choices, { agent: "codex", model: "default" });
    expect(resumed?.backend).toBe("codex");
    expect(resumed?.model).toBeUndefined();
    expect(conversationChoice(choices, { agent: "ollama", model: "ollama/qwen3.5:4b" })?.id).toBe(
      "ollama:qwen3.5:4b",
    );
    expect(conversationChoice(choices, { agent: "opencode", model: "default" })).toBeUndefined();
    expect(conversationChoice(choices, { agent: "codex", model: "gone" })).toBeUndefined();
  });

  it("keeps the orchestrator inside the selected set and auto-selects new installs", () => {
    const directory = mkdtempSync(join(tmpdir(), "baton-agent-preferences-"));
    const file = join(directory, "agents.json");
    const store = new AgentPreferenceStore(file);
    const first = buildAgentChoices(listed({ claude: true, codex: ["gpt-6-sol"] }));
    const initial = store.catalog(first);
    expect(initial.selected).toEqual(first.map((choice) => choice.id));
    expect(initial.orchestrator).toBe("claude-code:sonnet");

    const selected = ["claude-code:haiku", "codex:gpt-6-sol"];
    const updated = store.update({ selected, orchestrator: "codex:gpt-6-sol" }, first);
    expect(updated.selected).toEqual(selected);
    expect(updated.orchestrator).toBe("codex:gpt-6-sol");
    const withNewInstall = buildAgentChoices(
      listed({ claude: true, codex: ["gpt-6-sol"], agy: true }),
    );
    const refreshed = new AgentPreferenceStore(file).catalog(withNewInstall);
    expect(refreshed.selected).toEqual([...selected, "antigravity:default"]);
    expect(store.update({ selected: ["claude-code:haiku"] }, first).orchestrator).toBe(
      "claude-code:haiku",
    );
    expect(() => store.update({ selected, orchestrator: "claude-code:opus" }, first)).toThrow(
      "The orchestrator must be one of the selected agents.",
    );
  });

  it("offers every model again when the saved selection came from the removed checkboxes", () => {
    const file = join(mkdtempSync(join(tmpdir(), "baton-agent-hidden-")), "agents.json");
    const choices = buildAgentChoices(listed({ claude: true, agy: true }));
    const known = choices.map((choice) => choice.id);
    writeFileSync(
      file,
      JSON.stringify({ version: 1, known, selected: ["claude-code:haiku"], orchestrator: null }),
    );
    expect(new AgentPreferenceStore(file).catalog(choices).selected).toEqual(known);
    expect(new AgentPreferenceStore(file).catalog(choices).selected).toEqual(known);
  });

  it("shows why Santaro cannot use a provider, without letting it be picked", () => {
    const choices = buildAgentChoices(
      listed({
        claude: true,
        problems: [{ backend: "codex", error: "reading the Codex model list failed" }],
      }),
    );
    const codex = choices.find((choice) => choice.backend === "codex");
    expect(codex).toMatchObject({
      available: false,
      canOrchestrate: false,
      installHint: "reading the Codex model list failed",
    });
    const store = new AgentPreferenceStore(
      join(mkdtempSync(join(tmpdir(), "baton-agent-unavailable-")), "agents.json"),
    );
    expect(store.catalog(choices).selected).not.toContain("codex:unavailable");
    expect(() => store.update({ selected: ["codex:unavailable"] }, choices)).toThrow(
      "Choose an installed agent.",
    );
  });

  it("defaults AgentChoice.available to true for legacy payloads", () => {
    const parsed = AgentChoice.parse({
      id: "codex:gpt-6-sol",
      backend: "codex",
      label: "Codex",
      efforts: ["medium"],
    });
    expect(parsed.available).toBe(true);
  });
});
