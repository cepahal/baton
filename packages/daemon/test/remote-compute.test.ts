import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import pino from "pino";
import { describe, expect, it } from "vitest";
import type { BatonApp } from "../src/handoff-routes.js";
import type { LocalSessions } from "../src/local-sessions.js";
import { pruneTasks, REMOTE_TASKS_FILE, RemoteCompute } from "../src/remote-compute.js";
import { loadMachineIdentity } from "../src/remote-identity.js";
import { RemotePeerStore } from "../src/remote-peer-store.js";
import { parseTailscaleStatus } from "../src/tailscale.js";

const logger = pino({ level: "silent" });
const sessions = { observe() {} } as unknown as LocalSessions;

/** The shape `tailscale status --json` really prints: StableNodeID in `ID`, public key as the map key. */
const realStatus = {
  BackendState: "Running",
  Self: {
    ID: "nSelf1CNTRL",
    HostName: "desk-a",
    DNSName: "desk-a.tail1234.ts.net.",
    OS: "windows",
    Online: true,
    TailscaleIPs: ["100.101.102.1", "fd7a:115c:a1e0::1"],
  },
  Peer: {
    "nodekey:aaaa": {
      ID: "n7nRw1xH7J11CNTRL",
      HostName: "mac-mini",
      DNSName: "mac-mini.tail1234.ts.net.",
      OS: "macOS",
      Online: true,
      TailscaleIPs: ["100.101.102.2", "fd7a:115c:a1e0::2"],
    },
  },
};

const stateDir = () => mkdtempSync(join(tmpdir(), "baton-remote-"));

async function compute(
  dir: string,
  extra: { calls?: string[]; status?: unknown; posts?: Array<{ url: string; body: unknown }> } = {},
) {
  const tailnet = async () => {
    extra.calls?.push("tailnet");
    return parseTailscaleStatus(extra.status ?? realStatus);
  };
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    extra.posts?.push({
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 202 });
  }) as typeof fetch;
  return RemoteCompute.create(
    dir,
    sessions,
    logger,
    {},
    { tailnet, fetch: fakeFetch, notify: async () => {} },
  );
}

async function localApp(remote: RemoteCompute) {
  const app = Fastify();
  remote.registerLocalRoutes(app as unknown as BatonApp);
  await app.ready();
  return app;
}

describe("pairing a real Tailscale peer", () => {
  it("accepts a StableNodeID, which is not a UUID", async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    const remote = await compute(stateDir(), { posts });
    expect(remote).toBeDefined();
    const app = await localApp(remote as RemoteCompute);
    const response = await app.inject({
      method: "POST",
      url: "/local/remote/pair/request",
      payload: { id: "n7nRw1xH7J11CNTRL" },
    });
    expect(response.statusCode).toBe(202);
    expect(posts[0]?.url).toBe("http://100.101.102.2:7778/remote/v1/pair/request");
  });

  it("still requires the id to match an online peer", async () => {
    const remote = await compute(stateDir());
    const app = await localApp(remote as RemoteCompute);
    const response = await app.inject({
      method: "POST",
      url: "/local/remote/pair/request",
      payload: { id: "nNotOnTheTailnet" },
    });
    expect(response.statusCode).toBe(409);
    const bad = await app.inject({
      method: "POST",
      url: "/local/remote/pair/request",
      payload: { id: "" },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe("status()", () => {
  it("returns cached results without calling Tailscale", async () => {
    const calls: string[] = [];
    const remote = (await compute(stateDir(), { calls })) as RemoteCompute;
    await remote.start();
    const before = calls.length;
    for (let i = 0; i < 20; i += 1) remote.status();
    expect(calls.length).toBe(before);
    expect(remote.status()).toMatchObject({ enabled: true, tailnet: { running: true } });
    await remote.close();
  });
});

describe("saved remote state", () => {
  it("loads a bare tasks file over 256 tasks and prunes finished ones to the newest 200", async () => {
    const dir = stateDir();
    const identity = loadMachineIdentity(join(dir, "remote-machine-identity.json"));
    const tasks = Array.from({ length: 300 }, (_, i) => ({
      id: crypto.randomUUID(),
      direction: "outgoing",
      peerMachineId: identity.machineId,
      peerName: "mac-mini",
      peerAddress: "100.101.102.2",
      requesterMachineId: identity.machineId,
      requesterAgent: "agent",
      requesterUser: "user",
      modelId: "remote:codex",
      backend: "codex",
      classification: "open",
      workspaceId: "w",
      workingDirectory: ".",
      prompt: "p",
      files: [],
      reads: [],
      intents: [],
      state: "completed",
      requestedAt: new Date(i * 1000).toISOString(),
      updatedAt: new Date(i * 1000).toISOString(),
      approvalEvents: [],
    }));
    writeFileSync(
      join(dir, "remote-tasks.json"),
      JSON.stringify({ version: 1, tasks: [...tasks, { nonsense: true }] }),
    );
    const remote = await compute(dir);
    expect(remote).toBeDefined();
    const kept = ((remote as RemoteCompute).status().tasks as unknown[]).length;
    expect(kept).toBe(200);
  });

  it("migrates the bare shape and prunes only finished tasks", () => {
    const migrated = REMOTE_TASKS_FILE.migrations[0]?.({ version: 1, tasks: [1, 2] });
    expect(migrated).toEqual([1, 2]);
    expect(pruneTasks([], 200)).toEqual([]);
  });

  it("loads a bare peers file with more than 256 pending requests", async () => {
    const dir = stateDir();
    const pending = Array.from({ length: 300 }, () => ({ nonsense: true }));
    writeFileSync(
      join(dir, "remote-peers.json"),
      JSON.stringify({ version: 1, peers: [], pending, seenNonces: [], audit: [] }),
    );
    const remote = await compute(dir);
    expect(remote).toBeDefined();
  });

  it("disables shared compute instead of throwing when peers cannot be loaded", async () => {
    const dir = stateDir();
    writeFileSync(join(dir, "remote-peers.json"), JSON.stringify({ version: 99, data: {} }));
    await expect(compute(dir)).resolves.toBeUndefined();
  });

  it("fails closed, for remote compute only, on a damaged identity file", async () => {
    const dir = stateDir();
    writeFileSync(join(dir, "remote-machine-identity.json"), "{ not json");
    await expect(compute(dir)).resolves.toBeUndefined();
  });
});

describe("remote listener routes", () => {
  it("answers hello with only {baton, protocol}", async () => {
    const remote = (await compute(stateDir())) as RemoteCompute;
    const app = Fastify();
    remote.registerRemoteRoutes(app);
    const response = await app.inject({
      method: "GET",
      url: "/remote/v1/hello",
      remoteAddress: "100.101.102.2",
    });
    expect(response.json()).toEqual({ baton: true, protocol: 1 });
    const outside = await app.inject({
      method: "GET",
      url: "/remote/v1/hello",
      remoteAddress: "192.168.1.5",
    });
    expect(outside.statusCode).toBe(404);
  });

  it("rate-limits pairing requests per source address", async () => {
    const remote = (await compute(stateDir())) as RemoteCompute;
    const app = Fastify();
    remote.registerRemoteRoutes(app);
    const codes: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/remote/v1/pair/request",
        payload: {},
        remoteAddress: "100.101.102.9",
      });
      codes.push(response.statusCode);
    }
    expect(codes.slice(0, 5)).toEqual([403, 403, 403, 403, 403]);
    expect(codes.slice(5)).toEqual([429, 429, 429]);
    const other = await app.inject({
      method: "POST",
      url: "/remote/v1/pair/request",
      payload: {},
      remoteAddress: "100.101.102.10",
    });
    expect(other.statusCode).toBe(403);
  });

  it("notifies the user about a new incoming pairing request", async () => {
    const notices: Array<{ title: string; body: string }> = [];
    const dir = stateDir();
    const remote = (await RemoteCompute.create(
      dir,
      sessions,
      logger,
      {},
      {
        tailnet: async () => parseTailscaleStatus(realStatus),
        notify: async (n) => {
          notices.push(n);
        },
      },
    )) as RemoteCompute;
    const app = Fastify();
    remote.registerRemoteRoutes(app);
    const other = loadMachineIdentity(join(stateDir(), "i.json"), {
      name: "mac-mini",
      os: "darwin",
      arch: "arm64",
    });
    const request = new RemotePeerStore().begin(
      { tailnetId: "nSelf1CNTRL", address: "100.101.102.1", name: "desk-a", os: "windows" },
      other,
    );
    const response = await app.inject({
      method: "POST",
      url: "/remote/v1/pair/request",
      payload: request.request,
      remoteAddress: "100.101.102.2",
    });
    expect(response.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notices[0]?.title).toContain("mac-mini");
    const pending = (remote.status().peers as { pending: Array<{ code: string | null }> }).pending;
    expect(pending[0]?.code).toMatch(/^\d{3} \d{3}$/);
    expect(notices[0]?.body).toContain(pending[0]?.code ?? "missing");
    mkdirSync(dir, { recursive: true });
  });
});
