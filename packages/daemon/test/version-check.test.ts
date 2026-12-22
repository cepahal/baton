import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BATON_VERSION, parseVersionFile } from "@baton/core";
import { describe, expect, it } from "vitest";
import { buildAgentChoices } from "../src/agent-catalog.js";
import { buildLaunchPlan } from "../src/orchestrator-runner.js";
import { checkoutRoot, currentVersionWarning } from "../src/version-check.js";
import { listed } from "./santaro-listing.js";

function checkout(version: string | undefined): string {
  const root = mkdtempSync(join(tmpdir(), "baton-version-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "");
  if (version !== undefined) {
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "version.md"), `# Baton version\n\n${version}\n`);
  }
  return root;
}

describe("version check", () => {
  it("keeps docs/version.md equal to BATON_VERSION", () => {
    const root = checkoutRoot();
    if (root === undefined) throw new Error("tests run inside the checkout");
    const text = readFileSync(join(root, "docs", "version.md"), "utf8");
    expect(parseVersionFile(text)).toBe(BATON_VERSION);
    expect(currentVersionWarning()).toBeUndefined();
  });

  it("warns when the checkout's version differs from the running build", () => {
    const warning = currentVersionWarning(checkout("1.1.0"), "1.0.0");
    expect(warning).toContain("running version 1.0.0");
    expect(warning).toContain("1.1.0");
    expect(currentVersionWarning(checkout("1.1.0"), "1.1.0")).toBeUndefined();
  });

  it("warns when the version file is missing, and stays quiet outside a checkout", () => {
    expect(currentVersionWarning(checkout(undefined), "1.0.0")).toContain("VERSION CHECK FAILED");
    expect(currentVersionWarning(undefined, BATON_VERSION)).toBeUndefined();
  });

  it("puts the warning first in what the orchestrator model is told", () => {
    const choice = buildAgentChoices(listed({ claude: true })).find(
      (item) => item.model === "haiku",
    );
    if (!choice) throw new Error("Haiku should appear in this deterministic catalog.");
    const plan = buildLaunchPlan({
      run: {
        id: "00000000-0000-4000-8000-000000000009",
        title: "Stale build",
        cwd: "C:/repo",
        agent: "claude-code",
        model: "haiku",
        effort: "high",
        selectedAgents: ["claude-code:haiku"],
        state: "ready",
        resumed: false,
      },
      choice,
      router: { command: "santaro", args: [], env: {} },
      instructions: "Route independently.",
      message: "Do the thing.",
      command: "claude",
      files: {
        result: join(mkdtempSync(join(tmpdir(), "baton-runner-")), "result.txt"),
        config: "unused.json",
        prompt: "unused.md",
      },
      versionWarning: "BATON VERSION MISMATCH: test",
    });
    const system = plan.args[plan.args.indexOf("--append-system-prompt") + 1];
    expect(system?.startsWith("BATON VERSION MISMATCH: test\n\nRoute independently.")).toBe(true);
  });
});
