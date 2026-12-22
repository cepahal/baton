import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAgentChoices } from "../src/agent-catalog.js";
import { writeService } from "../src/agentlink.js";
import { orchestratorInstructions } from "../src/delegation.js";
import { userFlow } from "../src/delegation-flow.js";
import { findKeegan, projectNames, ReferenceVault, vaultInstructions } from "../src/vault.js";
import { listed } from "./santaro-listing.js";

function home() {
  return mkdtempSync(join(tmpdir(), "baton-vault-"));
}

function keegan(dir: string) {
  const vault = join(dir, "vault");
  mkdirSync(join(vault, "Keegan", "Projects"), { recursive: true });
  writeFileSync(
    join(vault, "Keegan", "Projects", "Projects Home.md"),
    "# Projects\n- [[Baton Home|Baton]]\n- [[SkyNest]]\n- [[Projects Home]]\n",
  );
  writeService(
    {
      name: "keegan",
      mcp: { command: "python", args: ["-m", "keegan", "serve"], env: {} },
      info: { vault, projects: [{ name: "baton", root: "C:/repo" }] },
    },
    dir,
  );
  return vault;
}

describe("reference vault", () => {
  it("finds the Keegan graph server and the vault it indexes", async () => {
    const dir = home();
    const vault = keegan(dir);
    const found = findKeegan(dir);
    expect(found?.graph?.command).toBe("python");
    expect(found?.vault).toBe(vault);
    const reference = await new ReferenceVault(undefined, dir).current();
    expect(reference).toMatchObject({ vault, source: "keegan", projects: ["baton"] });
    expect(vaultInstructions(reference)).toContain("search_project");
  });

  it("reports nothing connected without a config, and remembers a chosen folder", async () => {
    const dir = home();
    const chosen = join(dir, "notes");
    mkdirSync(chosen);
    const file = join(dir, "vault.json");
    expect(await new ReferenceVault(file, dir).current()).toMatchObject({
      source: "none",
      projects: [],
    });
    await new ReferenceVault(file, dir).choose(chosen);
    const reference = await new ReferenceVault(file, dir).current();
    expect(reference).toMatchObject({ vault: chosen, source: "chosen" });
    expect(reference.graph).toBeUndefined();
    expect(vaultInstructions(reference)).toContain("Projects Home.md");
    await expect(new ReferenceVault(file, dir).choose(join(dir, "missing"))).rejects.toThrow();
  });

  it("falls back to wikilinks only without a Keegan index", () => {
    expect(findKeegan(home())).toBeUndefined();
    expect(projectNames("[[A Home]] [[B#x]] [[A Home]] [[Projects Home]]")).toEqual(["A", "B"]);
  });
});

describe("orchestrator instructions", () => {
  const run = { id: "00000000-0000-4000-8000-000000000000", cwd: "C:\\repo" };
  const nothing = { source: "none" as const, projects: [] };
  const choices = buildAgentChoices(
    listed({ claude: true, codex: ["gpt-6-sol"], agy: true, ollama: ["qwen3.5:4b"] }),
  );
  const selected = new Set(choices.map((choice) => choice.id));
  const pick = (id: string) => {
    const choice = choices.find((candidate) => candidate.id === id);
    if (!choice) throw new Error(`${id} should appear in this deterministic catalog.`);
    return choice;
  };
  const local = "ollama:qwen3.5:4b";

  it("require a delegation, waiting, file claims and verification", () => {
    const flow = userFlow(["antigravity:default"], choices, selected);
    const text = orchestratorInstructions(run, nothing, { flow });
    for (const phrase of [
      "must have delegated at least one task",
      "wait_for_tasks",
      "`files`",
      "cancel_task",
      "pnpm check",
      "[INPUT]",
      "no more than 2 local-model tasks at once",
    ])
      expect(text).toContain(phrase);
    expect(text).not.toContain("reference vault");
    expect(text).not.toContain("classifier chose");
  });

  it("offer the next layer and later local models, in the configured order", () => {
    const flow = userFlow(["antigravity:default", "codex:gpt-6-sol", local], choices, selected);
    const text = orchestratorInstructions(run, nothing, {
      orchestrator: pick("claude-code:opus"),
      flow,
    });
    expect(text).toContain(
      `Delegation flow: ${pick("claude-code:opus").label} -> ${pick("antigravity:default").label} -> ${pick("codex:gpt-6-sol").label} -> ${pick(local).label}.`,
    );
    expect(text).toContain('preferred_model="agy"');
    expect(text).toContain('preferred_model="ollama", model_name="qwen3.5:4b"');
    expect(text).not.toContain('preferred_model="codex"');
  });

  it("say why the classifier chose a flow and leave Keegan to the orchestrator", () => {
    const flow = { ...userFlow([local], choices, selected), reason: "a small change" };
    const text = orchestratorInstructions(
      run,
      {
        vault: "C:/vault",
        source: "keegan",
        graph: { command: "k", args: [], env: {} },
        projects: [],
      },
      { flow },
    );
    expect(text).toContain("classifier chose this flow for the task: a small change");
    expect(text).toContain("Workers can only read Keegan; you alone update it");
    expect(text).toContain("rebuild_project");
  });

  it("refuse a flow naming an agent that cannot be used", () => {
    expect(() => userFlow(["codex:gpt-6-sol"], choices, new Set())).toThrow(
      "is in your delegation order but cannot be used",
    );
    expect(() => userFlow(["codex:missing"], choices, selected)).toThrow("codex:missing");
    expect(userFlow(["ollama:qwen3.5:4b"], choices, new Set()).steps).toMatchObject([
      { backend: "ollama", model: "qwen3.5:4b" },
    ]);
  });
});
