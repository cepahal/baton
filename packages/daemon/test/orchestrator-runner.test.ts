import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAgentChoices } from "../src/agent-catalog.js";
import { buildLaunchPlan, finalReply } from "../src/orchestrator-runner.js";

const router = { command: "santaro", args: ["mcp"], env: { ROUTER_TOKEN: "test" } };

describe("orchestrator launch plans", () => {
  it("launches Claude Haiku as a selectable orchestrator with its requested effort", () => {
    const choice = buildAgentChoices(["claude"]).find((item) => item.model === "haiku");
    if (!choice) throw new Error("Haiku should appear in this deterministic catalog.");
    const plan = buildLaunchPlan({
      run: {
        id: "00000000-0000-4000-8000-000000000001",
        title: "Small task",
        cwd: "C:/repo",
        agent: "claude-code",
        model: "haiku",
        effort: "high",
        selectedAgents: ["claude-code:haiku"],
        state: "ready",
        resumed: false,
      },
      choice,
      router,
      instructions: "Route independently.",
      message: "Simplify this function.",
      command: "claude",
      files: {
        result: join(mkdtempSync(join(tmpdir(), "baton-runner-")), "result.txt"),
        config: "unused.json",
        prompt: "unused.md",
      },
    });

    expect(plan.args).toContain("haiku");
    expect(plan.args).toContain("high");
    expect(plan.args).toContain("--strict-mcp-config");
    expect(plan.input).toBe("Simplify this function.");
  });

  it("reads Codex's final answer file instead of its event stream", () => {
    const answer = "The proof is complete.";
    expect(finalReply("codex", '{"type":"thread.started"}\n', answer)).toEqual({ reply: answer });
    expect(
      finalReply(
        "codex",
        '{"type":"item.completed","item":{"type":"agent_message","text":"Recovered answer."}}',
      ),
    ).toEqual({ reply: "Recovered answer." });
  });
});
