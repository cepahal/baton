import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentTier, localFanOut, localModelBillions, MAX_LARGE_LOCAL } from "../src/delegation.js";
import { MemoryEventLog } from "../src/event-log.js";
import { Hub } from "../src/hub.js";
import { LocalSessions } from "../src/local-sessions.js";
import { createServer } from "../src/server.js";
import { SharedComputeHost, sharedComputeEnv } from "../src/shared-compute-host.js";
import {
  applyPushed,
  bundleForPull,
  checkoutPulled,
  mirrorHead,
  relativeWorkspacePath,
  taskPatch,
} from "../src/workspace-sync.js";
import { silent } from "./helpers.js";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-admin-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const linked = () => {
  const link = `${temp()}-link`;
  symlinkSync(temp(), link, "junction");
  dirs.unshift(link);
  return link;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

describe("admin-hosted workspace", () => {
  it.each([
    ["a plain folder", temp],
    ["a linked folder", linked],
  ])(
    "pulls and returns changes like git when the workspace is %s",
    async (_, workspace) => {
      const admin = workspace();
      const repo = join(admin, "app");
      execFileSync("git", ["init", "-q", repo]);
      writeFileSync(join(repo, "a.txt"), "one\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "init");
      writeFileSync(join(repo, "a.txt"), "one\ntwo\n");

      const pulled = await bundleForPull(admin, "app", undefined);
      expect(pulled.repo).toBe("app");
      const mirror = temp();
      const tree = await checkoutPulled(mirror, pulled, "00000000-0000-4000-8000-000000000001");
      expect(readFileSync(join(tree, "a.txt"), "utf8").replaceAll("\r", "")).toBe("one\ntwo\n");
      expect(await mirrorHead(mirror, "app")).toBe(pulled.commit);

      writeFileSync(join(tree, "b.txt"), "new\n");
      const patch = await taskPatch(tree, pulled.commit);
      const result = await applyPushed(
        admin,
        "app",
        pulled.commit,
        patch,
        "00000000-0000-4000-8000-000000000001",
        "remote change",
      );
      expect(result.branch).toBe("baton/remote-00000000-0000-4000-8000-000000000001");
      expect(git(repo, "show", `${result.branch}:b.txt`)).toBe("new");
      expect(readFileSync(join(repo, "a.txt"), "utf8").replaceAll("\r", "")).toBe("one\ntwo\n");
      expect(() => readFileSync(join(repo, "b.txt"))).toThrow();

      const again = await bundleForPull(admin, "app", pulled.commit);
      expect(again.bundle.length).toBeLessThan(pulled.bundle.length * 2);
      await checkoutPulled(mirror, again, "00000000-0000-4000-8000-000000000002");
    },
    90_000,
  );

  it("refuses paths that leave the workspace", () => {
    expect(() => relativeWorkspacePath("../etc")).toThrow();
    expect(() => relativeWorkspacePath("C:/x")).toThrow();
    expect(relativeWorkspacePath("app/src/")).toBe("app/src");
  });

  it("maps app settings to the shared compute env", () => {
    expect(
      sharedComputeEnv(
        { enabled: true, mode: "admin", root: "/w", classifications: { "remote:codex": "open" } },
        {},
      ),
    ).toMatchObject({
      BATON_WORKSPACE_ROLE: "admin",
      BATON_SHARED_WORKSPACE_ROOT: "/w",
      BATON_MODEL_CLASSIFICATIONS: '{"remote:codex":"open"}',
    });
    const follower = sharedComputeEnv(
      { enabled: true, mode: "follower", admin: "m1", classifications: {} },
      { BATON_SHARED_WORKSPACE_ROOT: "/old" },
    );
    expect(follower.BATON_WORKSPACE_ADMIN).toBe("m1");
    expect(follower.BATON_SHARED_WORKSPACE_ROOT).toBeUndefined();
  });

  it("stays off until switched on in the app, and saves the choice", async () => {
    const state = temp();
    const hub = new Hub({
      log: new MemoryEventLog({ maxBytes: 1024 * 1024 }),
      activeWindowMs: 100_000,
      logger: silent,
    });
    const catalog = new LocalSessions(silent, hub);
    const host = new SharedComputeHost(state, catalog, silent, false, {
      tailnet: async () => ({ running: false, peers: [] }),
    });
    await host.start();
    const app = await createServer(hub, silent, { localSessions: catalog, sharedCompute: host });
    const headers = { host: "127.0.0.1" };
    try {
      expect((await app.inject({ url: "/local/remote", headers })).json()).toEqual({
        enabled: false,
      });
      const off = await app.inject({ url: "/local/remote/tasks", method: "POST", headers });
      expect(off.statusCode).toBe(409);
      const saved = await app.inject({
        url: "/local/remote/settings",
        method: "PUT",
        headers,
        payload: { enabled: true, mode: "admin", root: state },
      });
      expect(saved.json()).toMatchObject({ running: true });
      const status = (await app.inject({ url: "/local/remote", headers })).json();
      expect(status.enabled).toBe(true);
      expect(readFileSync(join(state, "shared-compute.json"), "utf8")).toContain('"admin"');
      const viaPanel = await app.inject({
        url: "/mcp-app/action",
        method: "POST",
        headers: { ...headers, "x-baton-mcp-app": "1" },
        payload: { action: "local", id: "/local/remote/settings" },
      });
      expect(viaPanel.json().settings.enabled).toBe(true);
      const blocked = await app.inject({
        url: "/mcp-app/action",
        method: "POST",
        headers: { ...headers, "x-baton-mcp-app": "1" },
        payload: { action: "local", id: "/local/delegation" },
      });
      expect(blocked.statusCode).toBe(400);
    } finally {
      await app.close();
      await host.close();
    }
  });
});

describe("local fan-out orders", () => {
  it("sends well-defined work to the small and large local models, two large at a time", () => {
    const text = localFanOut([
      {
        id: "opencode:default",
        backend: "opencode",
        label: "OpenCode · configured model",
        local: false,
        canOrchestrate: true,
        available: true,
        classification: "unknown",
        efforts: [],
      },
      {
        id: "opencode:ollama/qwen",
        backend: "opencode",
        label: "Local · qwen",
        model: "ollama/qwen",
        local: true,
        canOrchestrate: true,
        available: true,
        classification: "unknown",
        efforts: [],
      },
    ]).join("\n");
    expect(text).toContain('preferred_model="ollama", model_name="qwen"');
    expect(text).toContain("Strong local models (OpenCode");
    expect(text).toContain(`at most ${MAX_LARGE_LOCAL}`);
    expect(text).toContain("round after round");
  });
});

describe("agent tiers", () => {
  const local = (model: string, canOrchestrate: boolean) => ({
    id: `x:${model}`,
    backend: "opencode" as const,
    label: `Local · ${model}`,
    model,
    local: true,
    canOrchestrate,
    available: true,
    classification: "unknown" as const,
    efforts: [],
  });
  it("ranks local models by size and works without OpenCode", () => {
    expect(localModelBillions("ollama/qwen3.5:27b")).toBe(27);
    expect(localModelBillions("ollama/qwen3.5-ats:4b")).toBe(4);
    expect(agentTier(local("ollama/qwen3.5:27b", false))).toBe("strong");
    expect(agentTier(local("ollama/qwen3:0.6b", false))).toBe("weak");
    const text = localFanOut([
      local("ollama/qwen3.5:27b", false),
      local("ollama/qwen3:4b", false),
    ]).join("\n");
    expect(text).toContain("OpenCode is not installed");
    expect(text).toContain(
      'Strong local models (Local · ollama/qwen3.5:27b via route_task preferred_model="ollama", model_name="qwen3.5:27b"',
    );
    expect(text).toContain(
      'Weak local models (Local · ollama/qwen3:4b via route_task preferred_model="ollama", model_name="qwen3:4b"',
    );
  });
});
