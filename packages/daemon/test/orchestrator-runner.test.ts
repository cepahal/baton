import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAgentChoices } from "../src/agent-catalog.js";
import { buildLaunchPlan, finalReply } from "../src/orchestrator-runner.js";

const router = { command: "santaro", args: ["mcp"], env: { ROUTER_TOKEN: "test" } };

describe("orchestrator launch plans", () => {
  it("allows Windows Codex project builds to spawn Vite and Vitest", () => {
    const choice = buildAgentChoices(["codex"]).find((item) => item.backend === "codex");
    if (!choice) throw new Error("Codex should appear in this deterministic catalog.");
    const plan = buildLaunchPlan({
      run: {
        id: "00000000-0000-4000-8000-000000000003",
        title: "Fix UI",
        cwd: "C:/repo",
        agent: "codex",
        model: choice.model ?? "default",
        effort: "medium",
        selectedAgents: [choice.id],
        state: "ready",
        resumed: false,
      },
      choice,
      router,
      instructions: "Verify the build.",
      message: "Fix UI",
      command: "codex.exe",
      files: { result: "r.txt", config: "c.json", prompt: "p.md" },
      platform: "win32",
    });
    expect(
      plan.args.slice(plan.args.indexOf("--sandbox"), plan.args.indexOf("--sandbox") + 2),
    ).toEqual(["--sandbox", "danger-full-access"]);
    expect(plan.args.join(" ")).toContain("mcp_servers.santaro.enabled=true");
  });
  it("runs the orchestrator without a router when delegation is off", () => {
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
        orchestratorOnly: true,
      },
      choice,
      router: undefined,
      instructions: "Work directly.",
      message: "Simplify this function.",
      command: "claude",
      files: {
        result: join(mkdtempSync(join(tmpdir(), "baton-runner-")), "result.txt"),
        config: "unused.json",
        prompt: "unused.md",
      },
    });

    expect(plan.args.join(" ")).not.toContain("santaro");
    expect(plan.args.join(" ")).not.toContain("route_task");
  });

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

  it("launches Antigravity with configured model effort and conversation", () => {
    const choice = buildAgentChoices(["agy"])[0];
    if (!choice) throw new Error("Antigravity should appear in this deterministic catalog.");
    const plan = buildLaunchPlan({
      run: {
        id: "00000000-0000-4000-8000-000000000002",
        title: "Proof review",
        cwd: "C:/repo",
        agent: "antigravity",
        model: "default",
        effort: "max",
        selectedAgents: [choice.id],
        externalSessionId: "agy-conversation",
        state: "ready",
        resumed: true,
      },
      choice,
      router,
      instructions: "Check the result by differentiation.",
      message: "Solve y' = 2x.",
      command: "agy",
      files: { result: "unused.txt", config: "unused.json", prompt: "unused.md" },
    });

    expect(plan.args).toEqual([
      "-p",
      "--output-format",
      "text",
      "--effort",
      "max",
      "--conversation",
      "agy-conversation",
    ]);
    expect(plan.input).toContain("Use the Santaro MCP server");
    expect(plan.input).toContain("Solve y' = 2x.");
  });
});

describe("Windows cmd shims", () => {
  it("never puts the prompt in argv for a .cmd shim", async () => {
    const { buildLaunchPlan } = await import("../src/orchestrator-runner.js");
    const secret = '100% of $PATH & "quoted"\nsecond line';
    for (const backend of ["claude-code", "cursor"] as const) {
      const plan = buildLaunchPlan({
        run: { id: "r", effort: "default", cwd: "C:\\p", title: "t", resumed: false } as never,
        choice: { id: `${backend}:x`, backend, label: "x" } as never,
        router: { command: "santaro", args: [], env: {} },
        instructions: "INSTR",
        message: secret,
        command: "C:\\bin\\agent.cmd",
        files: { result: "r.txt", config: "c.json", prompt: "p.md" },
        platform: "win32",
      });
      expect(plan.args.some((arg) => arg.includes("second line"))).toBe(false);
      expect(
        plan.input.includes("second line") ||
          plan.files.some((f) => f.contents.includes("second line")),
      ).toBe(true);
    }
  });
});
