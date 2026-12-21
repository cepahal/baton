import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAgentChoices } from "../src/agent-catalog.js";
import { writeService } from "../src/agentlink.js";
import { orchestratorInstructions } from "../src/delegation.js";
import { findKeegan, projectNames, ReferenceVault, vaultInstructions } from "../src/vault.js";

function home() {
  return mkdtempSync(join(tmpdir(), "baton-vault-"));
}

/** A registered Keegan install and a vault with Projects Home. */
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
    // Keegan's own index names the projects search_project accepts.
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
  it("tell it to wait, split work by file, spill over and verify without asking", () => {
    const text = orchestratorInstructions(
      { id: "00000000-0000-4000-8000-000000000000", cwd: "C:\\repo" },
      { source: "none", projects: [] },
    );
    for (const phrase of [
      "wait_for_tasks",
      "`files`",
      "cancel_task",
      "first spillover",
      "pnpm check",
      "[INPUT]",
    ])
      expect(text).toContain(phrase);
    expect(text).not.toContain("reference vault");
  });

  it("gives the local router a neutral roster, Haiku delegation, and exact reload checks", () => {
    const choices = buildAgentChoices(["claude", "codex", "agy", "opencode"], ["qwen3.5:4b"]);
    const codex = choices.find((choice) => choice.id === "codex:default");
    if (!codex) throw new Error("Codex should appear in this deterministic catalog.");
    const text = orchestratorInstructions(
      { id: "00000000-0000-4000-8000-000000000000", cwd: "C:\\repo" },
      { source: "none", projects: [] },
      { orchestrator: codex, availableAgents: choices },
    );
    expect(text).toContain("Claude Code · Haiku");
    expect(text).toContain('preferred_model="claude", model_name="haiku"');
    expect(text).toContain("Do not favor the current orchestrator or its provider");
    expect(text).toContain('preferred_model="opencode"');
    expect(text).toContain('preferred_model="ollama", model_name="qwen3.5:4b"');
    expect(text).toContain('preferred_model="agy"');
    expect(text).toContain("suggest the best selected agent");
    expect(text).toContain("exact substitution/differentiation");
    expect(text).toContain("arbitrary-precision integer arithmetic");
    expect(text).toContain("starting a fresh run_local task");
  });

  it("passes the configured slot order into the roster and nested delegation instructions", () => {
    const choices = buildAgentChoices(["claude", "codex", "agy"], []);
    const agy = choices.find((choice) => choice.id === "antigravity:default");
    const codex = choices.find((choice) => choice.id === "codex:default");
    if (!agy || !codex) throw new Error("Expected both configured worker models.");
    const text = orchestratorInstructions(
      { id: "00000000-0000-4000-8000-000000000000", cwd: "C:\\repo" },
      { source: "none", projects: [] },
      { availableAgents: choices, order: [agy.id, codex.id] },
    );
    expect(text).toContain(`Orchestrator -> ${agy.label} -> ${codex.label} -> Local`);
    expect(text.indexOf('preferred_model="agy"')).toBeLessThan(
      text.indexOf('preferred_model="codex"'),
    );
  });
});
