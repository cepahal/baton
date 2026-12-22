import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatonEvent } from "@baton/core";
import Fastify from "fastify";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { LocalSessions } from "../src/local-sessions.js";
import {
  REMOTE_TASKS_FILE,
  RemoteCompute,
  remoteChoices,
  remoteModelName,
} from "../src/remote-compute.js";
import {
  loadMachineIdentity,
  type MachineIdentity,
  signRemoteMessage,
} from "../src/remote-identity.js";
import { RemotePeerStore } from "../src/remote-peer-store.js";
import { parseTailscaleStatus } from "../src/tailscale.js";
import { saveVersioned } from "../src/versioned-file.js";

const santaro = vi.hoisted(() => ({ codex: ["gpt-6.1-sol"] }));

vi.mock("../src/santaro-models.js", async () => {
  const { listed } = await import("./santaro-listing.js");
  const models = () => listed({ claude: true, codex: santaro.codex });
  return {
    santaroModels: models,
    refreshSantaroModels: async () => models(),
    ensureSantaroModels: async () => {},
  };
});

const logger = pino({ level: "silent" });

const node = (id: string, host: string, addresses: string[]) => ({
  ID: id,
  HostName: host,
  DNSName: `${host}.tail1234.ts.net.`,
  OS: "linux",
  Online: true,
  TailscaleIPs: addresses,
});
const status = (self: string[], peer: string[]) => ({
  BackendState: "Running",
  Self: node("nSelf1CNTRL", "worker", self),
  Peer: { "nodekey:aaaa": node("nPeer1CNTRL", "requester", peer) },
});

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const identityOf = (name: string): MachineIdentity =>
  loadMachineIdentity(join(tmp("baton-flow-id-"), "identity.json"), {
    name,
    os: "test",
    arch: "x",
  });

type Harness = {
  remote: RemoteCompute;
  requester: MachineIdentity;
  clock: { now: number };
  tailnet: { value: unknown };
  sessionEvents: BatonEvent[];
  listens: string[];
  fetches: Array<{ url: string; body: unknown }>;
  fetchImpl: { current: (url: string, body: unknown) => Promise<Response> };
  executed: string[];
  root: string;
};

async function harness(options: { state?: (dir: string) => void; selfAddresses?: string[] } = {}) {
  const dir = tmp("baton-flow-");
  options.state?.(dir);
  const root = tmp("baton-flow-root-");
  mkdirSync(join(root, "proj"));
  const bin = join(dir, "fake-binary");
  writeFileSync(bin, "");
  const env = {
    SANTARO_BINARY: bin,
    BATON_CLAUDE_BINARY: bin,
    BATON_SHARED_WORKSPACE_ROOT: root,
    BATON_REMOTE_PORT: "7799",
  };
  const clock = { now: Date.now() };
  const tailnet = {
    value: status(options.selfAddresses ?? ["100.101.102.1"], ["100.101.102.2"]) as unknown,
  };
  const sessionEvents: BatonEvent[] = [];
  const listens: string[] = [];
  const fetches: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = {
    current: async (_url: string, _body: unknown): Promise<Response> => {
      throw new Error("offline");
    },
  };
  const executed: string[] = [];
  const remote = (await RemoteCompute.create(
    dir,
    {
      observe: (events: BatonEvent[]) => sessionEvents.push(...events),
    } as unknown as LocalSessions,
    logger,
    env,
    {
      now: () => clock.now,
      tailnet: async () => parseTailscaleStatus(tailnet.value),
      listen: async (_server, address) => {
        listens.push(address);
      },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        fetches.push({ url: String(url), body });
        return fetchImpl.current(String(url), body);
      }) as typeof fetch,
      notify: async () => {},
      sampleResources: async () => ({
        sampledAt: 1,
        metrics: [{ id: "cpu", label: "CPU", utilizationPercent: 95 }],
      }),
      santaroClient: () => {
        executed.push("client");
        return {
          initialize: async () => {
            await new Promise(() => {});
          },
          callTool: async () => ({}),
          close: () => {},
        } as never;
      },
    },
  )) as RemoteCompute;
  const requester = identityOf("requester");
  return {
    remote,
    requester,
    clock,
    tailnet,
    sessionEvents,
    listens,
    fetches,
    fetchImpl,
    executed,
    root,
  } satisfies Harness;
}

function pair(h: Harness, address = "100.101.102.2") {
  const store = new RemotePeerStore();
  const now = h.clock.now;
  const request = store.begin(
    { tailnetId: "nSelf1CNTRL", address: "100.101.102.1", name: "worker", os: "linux" },
    h.requester,
    now,
  );
  h.remote.peers.receiveRequest(request.request, address, h.remote.identity, now);
  const accept = h.remote.peers.acceptIncoming(request.id, h.remote.identity, now);
  store.acceptOnInitiator(accept, "100.101.102.1", h.requester, now);
  const commit = store.acceptOutgoing(request.id, h.requester, now);
  h.remote.peers.commitIncoming(
    commit,
    address,
    h.remote.identity,
    now,
    parseTailscaleStatus(status(["100.101.102.1"], [address])).peers,
  );
}

describe("approval idempotency", () => {
  it("launches the model once when Yes is posted twice at the same time", async () => {
    const h = await harness();
    pair(h);
    await h.remote.refreshNow();
    const remoteApp = Fastify();
    h.remote.registerRemoteRoutes(remoteApp);
    const localApp = Fastify();
    h.remote.registerLocalRoutes(localApp as never);
    const id = crypto.randomUUID();
    const workspace = (h.remote.status().workspace as { id?: string }).id;
    await h.remote.start();
    const workspaceId = (h.remote.status().workspace as { id?: string }).id ?? workspace;
    expect(workspaceId).toBeTruthy();
    const task = signRemoteMessage(h.requester, {
      type: "task_request",
      id,
      modelId: "remote:claude-code",
      workspaceId,
      workingDirectory: "proj",
      prompt: "hello",
      files: [],
      reads: [],
      intents: [],
      requesterAgent: "agent",
      requesterUser: "user",
    });
    const accepted = await remoteApp.inject({
      method: "POST",
      url: "/remote/v1/tasks",
      payload: task,
      remoteAddress: "100.101.102.2",
    });
    expect(accepted.statusCode, accepted.body).toBe(202);
    const post = () =>
      localApp.inject({
        method: "POST",
        url: `/local/remote/tasks/${id}/approval`,
        payload: { decision: "yes" },
        remoteAddress: "127.0.0.1",
      });
    const responses = await Promise.all([post(), post()]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(responses.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expect(h.executed).toHaveLength(1);
    await h.remote.close();
  });
});

describe("listener binding", () => {
  it("binds once a Tailscale address appears and moves when it changes", async () => {
    const h = await harness({ selfAddresses: [] });
    await h.remote.start();
    expect(h.listens).toEqual([]);
    expect(h.remote.status().listener).toMatchObject({ running: false });

    h.tailnet.value = status(["100.101.102.1"], ["100.101.102.2"]);
    await h.remote.refreshNow();
    expect(h.listens).toEqual(["100.101.102.1"]);
    expect(h.remote.status().listener).toMatchObject({ running: true });

    await h.remote.refreshNow();
    expect(h.listens).toEqual(["100.101.102.1"]);

    h.tailnet.value = status(["100.101.102.77"], ["100.101.102.2"]);
    await h.remote.refreshNow();
    expect(h.listens).toEqual(["100.101.102.1", "100.101.102.77"]);
    await h.remote.close();
  });

  it("does not retry a failed bind to the same address for 15 seconds", async () => {
    const dir = tmp("baton-flow-");
    const clock = { now: 5_000 };
    let attempts = 0;
    const remote = (await RemoteCompute.create(
      dir,
      { observe() {} } as unknown as LocalSessions,
      logger,
      {},
      {
        now: () => clock.now,
        tailnet: async () => parseTailscaleStatus(status(["100.101.102.1"], [])),
        listen: async () => {
          attempts += 1;
          throw new Error("EADDRNOTAVAIL");
        },
      },
    )) as RemoteCompute;
    await remote.start();
    expect(attempts).toBe(1);
    clock.now += 5_000;
    await remote.refreshNow();
    expect(attempts).toBe(1);
    clock.now += 11_000;
    await remote.refreshNow();
    expect(attempts).toBe(2);
    await remote.close();
  });
});

describe("revoke retry", () => {
  it("keeps the notice while the peer is unreachable and drops it once it answers", async () => {
    const h = await harness();
    pair(h);
    await h.remote.start();
    const peer = h.remote.peers.revoke(h.requester.machineId);
    expect(peer).toBeDefined();
    h.remote.peers.queueRevoke(peer as never, h.clock.now);

    await h.remote.refreshNow();
    expect(h.fetches.filter((f) => f.url.endsWith("/pair/revoke"))).toHaveLength(1);
    expect(h.remote.peers.revokeQueue(h.clock.now)).toHaveLength(1);

    h.fetchImpl.current = async () =>
      new Response(JSON.stringify({ message: signRemoteMessage(h.requester, { ok: true }) }), {
        status: 200,
      });
    await h.remote.refreshNow();
    expect(h.fetches.filter((f) => f.url.endsWith("/pair/revoke"))).toHaveLength(2);
    expect(h.remote.peers.revokeQueue(h.clock.now)).toHaveLength(0);
    await h.remote.close();
  });

  it("treats a response over the size cap as no answer", async () => {
    const h = await harness();
    pair(h);
    await h.remote.start();
    const peer = h.remote.peers.revoke(h.requester.machineId);
    h.remote.peers.queueRevoke(peer as never, h.clock.now);
    h.fetchImpl.current = async () =>
      new Response(
        JSON.stringify({
          message: signRemoteMessage(h.requester, { ok: true }),
          pad: "x".repeat(1_500_000),
        }),
        { status: 200 },
      );
    await h.remote.refreshNow();
    expect(h.remote.peers.revokeQueue(h.clock.now)).toHaveLength(1);
    await h.remote.close();
  });
});

describe("following a peer's new address", () => {
  it("learns the node on the worker side and follows it to a new address", async () => {
    const h = await harness();
    pair(h);
    expect(h.remote.peers.find(h.requester.machineId)).toMatchObject({
      address: "100.101.102.2",
      tailnetId: "nPeer1CNTRL",
    });
    await h.remote.start();
    h.tailnet.value = status(["100.101.102.1"], ["100.101.102.88"]);
    await h.remote.refreshNow();
    expect(h.remote.peers.find(h.requester.machineId)?.address).toBe("100.101.102.88");
    await h.remote.close();
  });
});

describe("restoring saved tasks", () => {
  it("announces only the tasks the restart cut off", async () => {
    const base = {
      direction: "outgoing",
      peerMachineId: "m",
      peerName: "mac",
      peerAddress: "100.101.102.2",
      requesterMachineId: "m",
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
      requestedAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      approvalEvents: [],
    };
    const running = { ...base, id: crypto.randomUUID(), state: "running" };
    const done = { ...base, id: crypto.randomUUID(), state: "completed" };
    const dir = tmp("baton-flow-");
    await saveVersioned(join(dir, "remote-tasks.json"), REMOTE_TASKS_FILE.version, [running, done]);
    const events: BatonEvent[] = [];
    const remote = await RemoteCompute.create(
      dir,
      { observe: (batch: BatonEvent[]) => events.push(...batch) } as unknown as LocalSessions,
      logger,
      {},
      { notify: async () => {} },
    );
    expect(remote).toBeDefined();
    expect(events).toHaveLength(1);
    expect(events[0]?.sessionId).toBe(`santaro-orchestrator:${running.id}`);
  });
});

describe("remote routes", () => {
  it("limits every route per source address, not only pair/request", async () => {
    const h = await harness();
    const app = Fastify();
    h.remote.registerRemoteRoutes(app);
    let limited = 0;
    for (let i = 0; i < 320; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/remote/v1/capabilities",
        payload: {},
        remoteAddress: "100.101.102.9",
      });
      if (response.statusCode === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
    const other = await app.inject({
      method: "POST",
      url: "/remote/v1/capabilities",
      payload: {},
      remoteAddress: "100.101.102.10",
    });
    expect(other.statusCode).toBe(403);
  });
});

describe("remoteChoices", () => {
  it("offers only the providers Santaro lists", () => {
    const dir = tmp("baton-flow-");
    const bin = join(dir, "fake-binary");
    writeFileSync(bin, "");
    santaro.codex = [];
    try {
      const backends = remoteChoices({ SANTARO_BINARY: bin }).map((choice) => choice.backend);
      expect(backends).toContain("claude-code");
      expect(backends).not.toContain("codex");
      expect(backends).not.toContain("opencode");
    } finally {
      santaro.codex = ["gpt-6.1-sol"];
    }
  });

  it("lists each available codex model via Santaro, and derives model_name from the id", () => {
    const dir = tmp("baton-flow-");
    const bin = join(dir, "fake-binary");
    writeFileSync(bin, "");
    const env = {
      SANTARO_BINARY: bin,
      BATON_CLAUDE_BINARY: bin,
      BATON_CODEX_BINARY: bin,
      LOCALAPPDATA: dir,
      USERPROFILE: dir,
      HOME: dir,
    };
    const choices = remoteChoices(env);
    const codex = choices.filter((c) => c.backend === "codex");
    if (codex.length > 0) {
      expect(codex.map((c) => c.id)).toContain("remote:codex");
      const named = codex.filter((c) => c.id.startsWith("remote:codex:"));
      expect(named.length).toBeGreaterThan(0);
      for (const c of named) {
        expect(c.label.endsWith(" · via Santaro")).toBe(true);
        expect(c.efforts).toEqual(["default"]);
      }
    }
    expect(remoteModelName("remote:codex:astra")).toBe("astra");
    expect(remoteModelName("remote:codex")).toBeUndefined();
  });
});
