import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentChoice } from "@baton/core";
import { describe, expect, it } from "vitest";
import {
  AgentPreferenceStore,
  agentCommand,
  buildAgentChoices,
  CODEX_MODELS,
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
      ...CODEX_MODELS.map((model) => `codex:${model}`),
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
    expect(buildAgentChoices(["codex"]).map((choice) => choice.id)).toEqual([
      "codex:default",
      ...CODEX_MODELS.map((model) => `codex:${model}`),
    ]);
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

  it("includes the default Codex choice followed by one choice per CODEX_MODELS entry", () => {
    const codexChoices = buildAgentChoices(["codex"]);
    expect(codexChoices).toHaveLength(1 + CODEX_MODELS.length);
    expect(codexChoices[0]).toMatchObject({
      id: "codex:default",
      backend: "codex",
      label: "Codex · configured model",
    });
    expect(codexChoices[0]?.model).toBeUndefined();

    for (const [index, model] of CODEX_MODELS.entries()) {
      expect(codexChoices[index + 1]).toMatchObject({
        id: `codex:${model}`,
        backend: "codex",
        label: `Codex · ${model}`,
        model,
        local: false,
        canOrchestrate: true,
        available: true,
        classification: "unknown",
        efforts: codexChoices[0]?.efforts,
      });
    }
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

  it("exposes desktop apps missing CLIs as unavailable entries with install hints", () => {
    const choices = buildAgentChoices(
      ["opencode"],
      [],
      {},
      {
        desktopApps: ["codex", "cursor", "claude-code"],
        discoveredModels: [
          { id: "hf.co/org/model:Q4_K_M", source: "ollama" },
          {
            id: "lmstudio-community/Qwen2.5-7B-Instruct-GGUF-very-long-name".repeat(3),
            source: "lm-studio",
          },
        ],
      },
    );

    const codex = choices.find((c) => c.backend === "codex");
    const cursor = choices.find((c) => c.backend === "cursor");
    const claude = choices.find((c) => c.backend === "claude-code");
    expect(codex).toMatchObject({ available: false, canOrchestrate: false });
    expect(codex?.installHint).toBeTruthy();
    expect(cursor).toMatchObject({ available: false, canOrchestrate: false });
    expect(cursor?.installHint).toBeTruthy();
    expect(claude).toMatchObject({ available: false, canOrchestrate: false });
    expect(claude?.installHint).toBeTruthy();

    const hf = choices.find((c) => c.id === "opencode:ollama/hf.co/org/model:Q4_K_M");
    expect(hf).toMatchObject({ local: true, available: true, canOrchestrate: true });
    const lm = choices.find((c) => c.id.startsWith("opencode:lm-studio/"));
    expect(lm?.label.length).toBeLessThanOrEqual(128);

    // Preferences never auto-select unavailable entries, and pick them up once installed.
    const directory = mkdtempSync(join(tmpdir(), "baton-agent-unavailable-"));
    const file = join(directory, "agents.json");
    const store = new AgentPreferenceStore(file);
    const catalog = store.catalog(choices);
    expect(catalog.selected).not.toContain("codex:default");
    expect(catalog.selected).not.toContain("cursor:default");
    expect(() => store.update({ selected: ["codex:default"] }, choices)).toThrow(
      "Choose an installed agent.",
    );

    const afterInstall = buildAgentChoices(
      ["opencode", "codex"],
      [],
      {},
      {
        desktopApps: ["cursor"],
      },
    );
    const refreshed = new AgentPreferenceStore(file).catalog(afterInstall);
    expect(refreshed.selected).toContain("codex:default");
    expect(refreshed.selected).not.toContain("cursor:default");
  });

  it("defaults AgentChoice.available to true for legacy payloads", () => {
    const parsed = AgentChoice.parse({
      id: "codex:default",
      backend: "codex",
      label: "Codex",
      efforts: ["medium"],
    });
    expect(parsed.available).toBe(true);
  });
});
