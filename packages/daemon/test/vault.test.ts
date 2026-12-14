import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { orchestratorInstructions } from "../src/delegation.js";
import {
  findGraphServer,
  graphProjects,
  graphVault,
  projectNames,
  ReferenceVault,
  vaultInstructions,
} from "../src/vault.js";

function home() {
  return mkdtempSync(join(tmpdir(), "baton-vault-"));
}

/** A Keegan install: server script, its vault.txt, and a vault with Projects Home. */
function keegan(dir: string) {
  const vault = join(dir, "vault");
  mkdirSync(join(vault, "Keegan", "Projects"), { recursive: true });
  writeFileSync(
    join(vault, "Keegan", "Projects", "Projects Home.md"),
    "# Projects\n- [[Baton Home|Baton]]\n- [[SkyNest]]\n- [[Projects Home]]\n",
  );
  const plugin = join(dir, "keegan");
  mkdirSync(join(plugin, "skill"), { recursive: true });
  mkdirSync(join(plugin, "projects"), { recursive: true });
  writeFileSync(join(plugin, "skill", "vault.txt"), `${vault}\n`);
  const script = join(plugin, "projects", "server.py");
  writeFileSync(join(plugin, "projects", "projects.json"), JSON.stringify({ baton: "C:/repo" }));
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({
      mcpServers: { "keegan-graphify": { type: "stdio", command: "python", args: [script] } },
    }),
  );
  return vault;
}

describe("reference vault", () => {
  it("finds the Keegan graph server and the vault it indexes", async () => {
    const dir = home();
    const vault = keegan(dir);
    const server = findGraphServer(dir);
    expect(server?.command).toBe("python");
    expect(graphVault(server)).toBe(vault);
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
    expect(graphProjects(undefined)).toEqual([]);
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
});
