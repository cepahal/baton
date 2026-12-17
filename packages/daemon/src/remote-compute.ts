import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { type BatonEvent, SantaroClaims } from "@baton/core";
import Fastify, { type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import { z } from "zod";
import { availableAgentChoices } from "./agent-catalog.js";
import { isDirectLoopback } from "./auth.js";
import { santaroServer } from "./delegation.js";
import type { BatonApp } from "./handoff-routes.js";
import type { LocalSessions } from "./local-sessions.js";
import { loadMachineIdentity, signRemoteMessage, verifyRemoteMessage } from "./remote-identity.js";
import { RemotePeerStore } from "./remote-peer-store.js";
import {
  evaluateResourceApproval,
  needsResourceApproval,
  overResourceThreshold,
  type ResourceSnapshot,
  sampleLocalResources,
  sampleRollingResources,
} from "./resource-gate.js";
import { readSantaroClaims } from "./santaro.js";
import { mcpPayload, SantaroMcpClient } from "./santaro-mcp-client.js";
import { resolveSharedPath, sharedWorkspaceId, verifySharedWorkspace } from "./shared-workspace.js";
import { isTailscaleAddress, readTailscaleStatus } from "./tailscale.js";

const Backend = z.enum(["claude-code", "codex", "antigravity", "opencode"]);
const RemoteChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  backend: Backend,
  classification: z.enum(["open", "non-open", "unknown"]),
  efforts: z.array(z.string()),
});
const TaskState = z.enum([
  "waiting_for_worker",
  "checking_resources",
  "waiting_for_local_approval",
  "queued",
  "starting",
  "running",
  "completed",
  "failed",
  "cancelled",
  "denied",
  "disconnected",
]);
const RemoteTask = z.object({
  id: z.uuid(),
  direction: z.enum(["incoming", "outgoing"]),
  peerMachineId: z.string().min(1).max(256),
  peerName: z.string().min(1).max(128),
  peerAddress: z.string().min(1).max(128),
  requesterMachineId: z.string().min(1).max(128),
  requesterAgent: z.string().min(1).max(128),
  requesterUser: z.string().min(1).max(128),
  modelId: z.string().min(1).max(256),
  backend: Backend,
  classification: z.enum(["open", "non-open", "unknown"]),
  workspaceId: z.string().min(1).max(256),
  workingDirectory: z.string().min(1).max(2048),
  prompt: z.string().min(1).max(32_000),
  files: z.array(z.string().max(1024)).max(128),
  reads: z.array(z.string().max(1024)).max(128),
  intents: z.array(z.string().max(1024)).max(128),
  state: TaskState,
  requestedAt: z.string(),
  updatedAt: z.string(),
  resources: z
    .object({
      sampledAt: z.number(),
      metrics: z.array(
        z.object({
          id: z.enum(["system_memory", "cpu", "gpu_compute", "gpu_memory"]),
          label: z.string(),
          utilizationPercent: z.number().min(0).max(100),
        }),
      ),
    })
    .optional(),
  approvalExpiresAt: z.number().optional(),
  approvalEvents: z
    .array(
      z.object({
        at: z.string(),
        event: z.enum([
          "requested",
          "displayed",
          "accepted",
          "denied",
          "expired",
          "reapproved",
          "executed",
        ]),
        detail: z.string().optional(),
      }),
    )
    .max(64),
  santaroTaskId: z.string().optional(),
  claims: SantaroClaims.optional(),
  result: z.string().max(256_000).optional(),
  error: z.string().max(4000).optional(),
});
type RemoteTaskRecord = z.infer<typeof RemoteTask>;
const SavedTasks = z.object({ version: z.literal(1), tasks: z.array(RemoteTask).max(256) });
const RemoteTaskSummary = RemoteTask.omit({ prompt: true }).extend({
  promptPreview: z.string().max(800),
});
const Dispatch = z.object({
  peerMachineId: z.string().min(1).max(128),
  modelId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  workingDirectory: z.string().min(1).max(2048),
  prompt: z.string().trim().min(1).max(32_000),
  files: z.array(z.string().max(1024)).max(128).default([]),
  reads: z.array(z.string().max(1024)).max(128).default([]),
  intents: z.array(z.string().max(1024)).max(128).default([]),
  requesterAgent: z.string().trim().min(1).max(128).default("Baton user"),
});
const TaskEnvelope = z.object({
  type: z.literal("task_request"),
  id: z.uuid(),
  modelId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  workingDirectory: z.string().min(1).max(2048),
  prompt: z.string().min(1).max(32_000),
  files: z.array(z.string().max(1024)).max(128),
  reads: z.array(z.string().max(1024)).max(128),
  intents: z.array(z.string().max(1024)).max(128),
  requesterAgent: z.string().min(1).max(128),
  requesterUser: z.string().min(1).max(128),
});
const TaskAck = z.object({
  id: z.uuid(),
  state: TaskState,
  resources: RemoteTask.shape.resources.optional(),
  approvalExpiresAt: z.number().optional(),
});
const TaskIdEnvelope = z.object({ type: z.enum(["task_status", "task_cancel"]), id: z.uuid() });
const PairId = z.object({ id: z.uuid() });
const Approval = z.object({ decision: z.enum(["yes", "no"]) });

type RemoteChoice = {
  id: string;
  label: string;
  backend: z.infer<typeof Backend>;
  classification: "open" | "non-open" | "unknown";
  efforts: string[];
};
type TargetTask = { record: RemoteTaskRecord; client?: SantaroMcpClient; cancel?: AbortController };

function santaroBackend(backend: z.infer<typeof Backend>): string {
  return backend === "claude-code" ? "claude" : backend === "antigravity" ? "agy" : backend;
}

function remoteChoices(env: NodeJS.ProcessEnv = process.env): RemoteChoice[] {
  if (!santaroServer(env)) return [];
  const found = availableAgentChoices(env);
  const providers = new Set(found.map((choice) => choice.backend));
  const classifications = (() => {
    try {
      const value: unknown = JSON.parse(env.BATON_MODEL_CLASSIFICATIONS ?? "{}");
      return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  })();
  const candidates: Array<{ backend: z.infer<typeof Backend>; label: string; efforts: string[] }> =
    [
      {
        backend: "claude-code",
        label: "Claude Code · Santaro configured model",
        efforts: ["default"],
      },
      { backend: "codex", label: "Codex · Santaro configured model", efforts: ["default"] },
      {
        backend: "antigravity",
        label: "Antigravity · Santaro configured model",
        efforts: ["default"],
      },
      { backend: "opencode", label: "OpenCode · Santaro configured model", efforts: ["default"] },
    ];
  return candidates
    .filter(({ backend }) => providers.has(backend))
    .map(({ backend, label, efforts }) => {
      const id = `remote:${backend}`;
      const configured = classifications[id] ?? classifications[`${backend}:default`];
      const classification =
        configured === "open" || configured === "non-open" ? configured : "unknown";
      return { id, label, backend, classification, efforts };
    });
}

function safeAddress(address: string) {
  return address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
}

function remoteUrl(address: string, port: number) {
  return `http://${safeAddress(address)}:${port}`;
}

function eventAgent(backend: RemoteTaskRecord["backend"]): BatonEvent["agent"] {
  return backend === "claude-code"
    ? "claude-code"
    : backend === "codex"
      ? "codex"
      : backend === "opencode"
        ? "local"
        : "agy";
}

/**
 * The opt-in shared-compute service. Its remote listener binds only to a local
 * Tailscale address. Every remote request is identity-signed and paired-peer checked.
 */
export class RemoteCompute {
  readonly identity;
  readonly peers: RemotePeerStore;
  readonly #tasks = new Map<string, TargetTask>();
  readonly #controllers = new Map<string, AbortController>();
  readonly #clients = new Map<string, SantaroMcpClient>();
  readonly #root = process.env.BATON_SHARED_WORKSPACE_ROOT?.trim() || undefined;
  readonly #workspaceId: string | undefined;
  readonly #taskFile: string;
  #remoteServer?: FastifyInstance;
  #poller?: ReturnType<typeof setInterval>;
  #seq = new Map<string, number>();
  #lastTailnet?: ReturnType<typeof readTailscaleStatus>;
  #lastTailnetAt = 0;
  #lastWorkspace?: Record<string, unknown>;
  #lastWorkspaceAt = 0;

  constructor(
    readonly stateDir: string,
    readonly sessions: LocalSessions,
    readonly logger: Logger,
    readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.identity = loadMachineIdentity(join(stateDir, "remote-machine-identity.json"));
    this.peers = new RemotePeerStore(join(stateDir, "remote-peers.json"));
    this.#taskFile = join(stateDir, "remote-tasks.json");
    try {
      this.#workspaceId = this.#root
        ? sharedWorkspaceId(this.#root, env.BATON_SHARED_WORKSPACE_ID)
        : undefined;
    } catch {
      this.#workspaceId = undefined;
    }
    this.#loadTasks();
  }

  async start() {
    const configured = this.#root !== undefined;
    if (configured) {
      try {
        verifySharedWorkspace(this.#root as string);
      } catch (error) {
        this.logger.warn(
          { error },
          "shared workspace is not ready; remote execution stays disabled",
        );
      }
    }
    const tailnet = readTailscaleStatus(this.env);
    const address = tailnet.self?.addresses.find((item) => isTailscaleAddress(item));
    if (tailnet.running && address) {
      const server = Fastify({ logger: false, bodyLimit: 1_000_000 });
      this.#registerRemoteRoutes(server);
      try {
        const port = Number(this.env.BATON_REMOTE_PORT ?? 7778);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          throw new Error("BATON_REMOTE_PORT must be a valid port.");
        await server.listen({ host: address, port });
        this.#remoteServer = server;
        this.logger.info(
          { address, port, workspaceConfigured: configured },
          "remote compute listener bound to the Tailscale interface",
        );
      } catch (error) {
        await server.close().catch(() => {});
        this.logger.warn(
          { error, address },
          "could not start the Tailscale remote compute listener",
        );
      }
    }
    this.#poller = setInterval(() => {
      this.#expireApprovals();
      void this.#pollOutgoing();
    }, 2500);
    this.#poller.unref();
  }

  async close() {
    if (this.#poller) clearInterval(this.#poller);
    for (const [id, controller] of this.#controllers) {
      const item = this.#tasks.get(id);
      const client = this.#clients.get(id);
      if (client && item?.record.santaroTaskId) {
        try {
          await client.callTool(
            "cancel_task",
            { task_id: item.record.santaroTaskId },
            AbortSignal.timeout(1500),
          );
        } catch {
          // Killing the target-side MCP process below is the fallback on shutdown.
        }
      }
      controller.abort();
      client?.close(true);
    }
    for (const item of this.#tasks.values()) {
      if (!isTerminal(item.record.state))
        this.#update(item, {
          state: "disconnected",
          error: "Baton stopped before this task finished; it will not resume automatically.",
        });
    }
    if (this.#remoteServer) await this.#remoteServer.close();
  }

  status(): Record<string, unknown> {
    const now = Date.now();
    if (!this.#lastTailnet || now - this.#lastTailnetAt > 3000) {
      this.#lastTailnet = readTailscaleStatus(this.env);
      this.#lastTailnetAt = now;
    }
    const tailnet = this.#lastTailnet;
    if (!this.#lastWorkspace || now - this.#lastWorkspaceAt > 10_000) {
      this.#lastWorkspace = { configured: this.#root !== undefined, ready: false };
      if (this.#root) {
        try {
          this.#lastWorkspace = {
            configured: true,
            ready: true,
            ...verifySharedWorkspace(this.#root),
            id: this.#workspaceId,
          };
        } catch (error) {
          this.#lastWorkspace = {
            configured: true,
            ready: false,
            id: this.#workspaceId,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      this.#lastWorkspaceAt = now;
    }
    const workspace = this.#lastWorkspace;
    const paired = this.peers.snapshot();
    const onlineAddresses = new Set(
      tailnet.peers.filter((peer) => peer.online).flatMap((peer) => peer.addresses),
    );
    return {
      identity: (() => {
        const { privateKey: _privateKey, ...publicIdentity } = this.identity;
        return publicIdentity;
      })(),
      tailnet: {
        ...tailnet,
        peers: tailnet.peers.map((peer) => ({
          ...peer,
          paired: paired.peers.some(
            (item) =>
              item.address === peer.addresses.find((address) => onlineAddresses.has(address)),
          ),
        })),
      },
      peers: paired,
      workspace,
      listener: {
        running: Boolean(this.#remoteServer),
        port: Number(this.env.BATON_REMOTE_PORT ?? 7778),
      },
      models: remoteChoices(this.env),
      tasks: [...this.#tasks.values()].map(({ record }) => this.#publicTask(record)),
    };
  }

  registerLocalRoutes(app: BatonApp) {
    app.get("/local/remote", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      return reply.header("cache-control", "no-store").send(this.status());
    });
    app.post("/local/remote/pair/request", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const input = PairId.safeParse(req.body);
      if (!input.success)
        return reply.code(400).send({ error: "Select a discovered Tailscale peer." });
      const tailnet = readTailscaleStatus(this.env);
      const peer = tailnet.peers.find((item) => item.id === input.data.id && item.online);
      const address = peer?.addresses.find(isTailscaleAddress);
      if (!tailnet.running || !peer || !address)
        return reply.code(409).send({ error: "The Tailscale peer is offline or unreachable." });
      const begun = this.peers.begin(
        { tailnetId: peer.id, address, name: peer.name, os: peer.os },
        this.identity,
      );
      try {
        const response = await this.#post(address, "/remote/v1/pair/request", begun.request);
        if (!response.ok) throw new Error(response.error ?? "Pairing request was rejected.");
        return reply.code(202).send({ requestId: begun.id });
      } catch (error) {
        this.peers.reject(begun.id);
        return reply.code(503).send({
          error: error instanceof Error ? error.message : "Could not reach the Tailscale peer.",
        });
      }
    });
    app.post<{ Params: { id: string } }>("/local/remote/pair/:id/accept", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      try {
        const pending = this.peers
          .snapshot()
          .pending.find((item) => item.id === req.params.id && item.direction === "incoming");
        if (!pending) return reply.code(404).send({ error: "Incoming pairing request not found." });
        const acceptance = this.peers.acceptIncoming(req.params.id, this.identity);
        const response = await this.#post(
          pending.target.address,
          "/remote/v1/pair/accept",
          acceptance,
        );
        if (!response.ok)
          throw new Error(response.error ?? "The initiating machine rejected pairing.");
        return reply.code(202).send({ ok: true });
      } catch (error) {
        return reply
          .code(409)
          .send({ error: error instanceof Error ? error.message : "Could not accept pairing." });
      }
    });
    app.post<{ Params: { id: string } }>("/local/remote/pair/:id/approve", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      try {
        const pending = this.peers
          .snapshot()
          .pending.find((item) => item.id === req.params.id && item.direction === "outgoing");
        if (!pending) return reply.code(404).send({ error: "Outgoing pairing request not found." });
        const commit = this.peers.acceptOutgoing(req.params.id, this.identity);
        const complete = await this.#post(pending.target.address, "/remote/v1/pair/commit", commit);
        if (!complete.ok || !complete.message)
          throw new Error(complete.error ?? "The target did not confirm the pairing.");
        this.peers.completeOutgoing(complete.message, pending.target.address);
        return reply.send({ ok: true });
      } catch (error) {
        return reply
          .code(409)
          .send({ error: error instanceof Error ? error.message : "Could not complete pairing." });
      }
    });
    app.post<{ Params: { id: string } }>("/local/remote/pair/:id/reject", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const pending = this.peers.snapshot().pending.find((item) => item.id === req.params.id);
      if (!pending) return reply.code(404).send({ error: "Pairing request not found." });
      const rejection = this.peers.rejectionMessage(req.params.id, this.identity);
      this.peers.reject(req.params.id);
      let remoteNotified = false;
      try {
        await this.#post(pending.target.address, "/remote/v1/pair/reject", rejection);
        remoteNotified = true;
      } catch {
        // Local decline takes effect immediately, even when the peer is offline.
      }
      return reply.send({ ok: true, remoteNotified });
    });
    app.post<{ Params: { id: string } }>("/local/remote/peers/:id/revoke", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const peer = this.peers.find(req.params.id);
      if (!peer) return reply.code(404).send({ error: "Paired machine not found." });
      this.peers.revoke(peer.identity.machineId);
      let remoteNotified = false;
      try {
        await this.#signedPost(
          peer.address,
          "/remote/v1/pair/revoke",
          { type: "pair_revoke", machineId: this.identity.machineId },
          peer.identity,
        );
        remoteNotified = true;
      } catch {
        // Local revocation is effective immediately; the peer may be offline.
      }
      return reply.send({ ok: true, remoteNotified });
    });
    app.post("/local/remote/capabilities", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const body = z.object({ peerMachineId: z.string().min(1).max(128) }).safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: "Select a paired machine." });
      const peer = this.peers.find(body.data.peerMachineId);
      if (!peer) return reply.code(404).send({ error: "That machine is not paired." });
      try {
        const response = await this.#signedPost(
          peer.address,
          "/remote/v1/capabilities",
          { type: "capabilities" },
          peer.identity,
        );
        return reply.header("cache-control", "no-store").send(response);
      } catch (error) {
        return reply.code(503).send({
          error: error instanceof Error ? error.message : "Could not reach the paired machine.",
        });
      }
    });
    app.post("/local/remote/tasks", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const body = Dispatch.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: "Invalid remote task request." });
      if (!this.#root || !this.#workspaceId)
        return reply
          .code(503)
          .send({ error: "Configure BATON_SHARED_WORKSPACE_ROOT on this machine first." });
      try {
        verifySharedWorkspace(this.#root);
        if (body.data.workspaceId !== this.#workspaceId)
          return reply.code(409).send({
            error: "The workspace ID does not match this machine's mounted shared workspace.",
          });
        resolveSharedPath(this.#root, body.data.workingDirectory);
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : "The shared workspace is unavailable.",
        });
      }
      const peer = this.peers.find(body.data.peerMachineId);
      if (!peer) return reply.code(404).send({ error: "Pair the worker machine first." });
      let selected: RemoteChoice;
      try {
        const capabilities = await this.#signedPost(
          peer.address,
          "/remote/v1/capabilities",
          { type: "capabilities" },
          peer.identity,
        );
        if (capabilities.machineId !== peer.identity.machineId)
          return reply
            .code(403)
            .send({ error: "The capability response came from a different machine identity." });
        if (capabilities.workspaceReady !== true || capabilities.workspaceId !== this.#workspaceId)
          return reply.code(409).send({
            error: "The paired worker does not have the same verified shared workspace mounted.",
          });
        const choices = z.array(RemoteChoiceSchema).parse(capabilities.models);
        const targetChoice = choices.find((choice) => choice.id === body.data.modelId);
        if (!targetChoice)
          return reply
            .code(400)
            .send({ error: "The selected model is not available on the worker." });
        selected = targetChoice;
      } catch (error) {
        return reply.code(503).send({
          error:
            error instanceof Error ? error.message : "Could not verify the worker's capabilities.",
        });
      }
      const id = randomUUID();
      const record: RemoteTaskRecord = {
        id,
        direction: "outgoing",
        peerMachineId: peer.identity.machineId,
        peerName: peer.identity.name,
        peerAddress: peer.address,
        requesterMachineId: this.identity.machineId,
        requesterAgent: body.data.requesterAgent,
        requesterUser: userInfo().username || "local user",
        modelId: selected.id,
        backend: selected.backend,
        classification: selected.classification,
        workspaceId: this.#workspaceId,
        workingDirectory: body.data.workingDirectory,
        prompt: body.data.prompt,
        files: body.data.files,
        reads: body.data.reads,
        intents: body.data.intents,
        state: "waiting_for_worker",
        requestedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        approvalEvents: [],
      };
      const item: TargetTask = { record };
      this.#tasks.set(id, item);
      this.#saveTasks();
      this.#emit(item, `Remote task sent to ${peer.identity.name}: ${body.data.prompt}`);
      const payload = {
        type: "task_request" as const,
        id,
        modelId: selected.id,
        workspaceId: this.#workspaceId,
        workingDirectory: body.data.workingDirectory,
        prompt: body.data.prompt,
        files: body.data.files,
        reads: body.data.reads,
        intents: body.data.intents,
        requesterAgent: body.data.requesterAgent,
        requesterUser: record.requesterUser,
      };
      try {
        const response = TaskAck.parse(
          await this.#signedPost(peer.address, "/remote/v1/tasks", payload, peer.identity),
        );
        if (response.id !== id) throw new Error("The worker acknowledged a different task ID.");
        this.#update(item, {
          state: response.state,
          resources: response.resources as ResourceSnapshot | undefined,
          approvalExpiresAt: response.approvalExpiresAt,
        });
        return reply.code(202).send({ task: this.#publicTask(item.record) });
      } catch (error) {
        this.#update(item, {
          state: "disconnected",
          error: error instanceof Error ? error.message : "Worker is unreachable.",
        });
        return reply
          .code(503)
          .send({ error: item.record.error, task: this.#publicTask(item.record) });
      }
    });
    app.post<{ Params: { id: string } }>("/local/remote/tasks/:id/approval", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const decision = Approval.safeParse(req.body);
      if (!decision.success) return reply.code(400).send({ error: "Choose yes or no." });
      const item = this.#tasks.get(req.params.id);
      if (item?.record.direction !== "incoming")
        return reply.code(404).send({ error: "Local worker task not found." });
      if (item.record.state !== "waiting_for_local_approval")
        return reply.code(409).send({ error: "This task is not awaiting local approval." });
      if (decision.data.decision === "no") {
        const current = item.record.resources ?? { sampledAt: Date.now(), metrics: [] };
        const outcome = evaluateResourceApproval({
          decision: "no",
          expiresAt: item.record.approvalExpiresAt ?? 0,
          now: Date.now(),
          approvedSnapshot: current,
          currentSnapshot: current,
        });
        if (outcome !== "denied")
          return reply.code(409).send({ error: "Could not record the local denial." });
        this.#appendApproval(item, "denied", "Denied on the worker machine.");
        this.#update(item, { state: "denied" });
        return reply.send({ task: this.#publicTask(item.record) });
      }
      const approvedAt = item.record.approvalExpiresAt ?? 0;
      if (
        evaluateResourceApproval({
          decision: "yes",
          expiresAt: approvedAt,
          now: Date.now(),
          approvedSnapshot: item.record.resources ?? { sampledAt: Date.now(), metrics: [] },
          currentSnapshot: item.record.resources ?? { sampledAt: Date.now(), metrics: [] },
        }) === "expired"
      ) {
        this.#appendApproval(item, "expired", "The approval window expired.");
        this.#update(item, {
          state: "denied",
          error: "Local approval expired; the model was not started.",
        });
        return reply.code(409).send({ task: this.#publicTask(item.record) });
      }
      const current = await sampleRollingResources(() => sampleLocalResources(this.env));
      const outcome = evaluateResourceApproval({
        decision: "yes",
        expiresAt: approvedAt,
        now: Date.now(),
        approvedSnapshot: item.record.resources ?? current,
        currentSnapshot: current,
      });
      if (outcome === "expired") {
        this.#appendApproval(
          item,
          "expired",
          "The approval window expired while resources were being rechecked.",
        );
        this.#update(item, {
          state: "denied",
          error: "Local approval expired; the model was not started.",
        });
        return reply.code(409).send({ task: this.#publicTask(item.record) });
      }
      if (outcome === "reapprove") {
        this.#appendApproval(
          item,
          "reapproved",
          "Resource usage changed by more than 5 percentage points; fresh local approval is required.",
        );
        this.#update(item, {
          state: "waiting_for_local_approval",
          resources: current,
          approvalExpiresAt: Date.now() + 5 * 60_000,
        });
        return reply.code(409).send({
          error: "Resource use changed; review the new measurements and approve again.",
          task: this.#publicTask(item.record),
        });
      }
      this.#appendApproval(item, "accepted", "Allowed once on the worker machine.");
      this.#update(item, { state: "queued", resources: current, approvalExpiresAt: approvedAt });
      void this.#execute(item);
      return reply.code(202).send({ task: this.#publicTask(item.record) });
    });
    app.post<{ Params: { id: string } }>("/local/remote/tasks/:id/cancel", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const item = this.#tasks.get(req.params.id);
      if (!item) return reply.code(404).send({ error: "Remote task not found." });
      if (item.record.direction === "outgoing") {
        const peer = this.peers.find(item.record.peerMachineId);
        if (!peer) return reply.code(409).send({ error: "The paired worker was revoked." });
        try {
          const result = await this.#signedPost(
            peer.address,
            "/remote/v1/tasks/cancel",
            { type: "task_cancel", id: item.record.id },
            peer.identity,
          );
          this.#update(item, {
            state: result.state === "cancelled" ? "cancelled" : item.record.state,
          });
        } catch (error) {
          return reply.code(503).send({
            error: error instanceof Error ? error.message : "Could not cancel the remote task.",
          });
        }
      } else {
        await this.#cancel(item);
      }
      return reply.send({ task: this.#publicTask(item.record) });
    });
  }

  #registerRemoteRoutes(app: FastifyInstance) {
    const tailscaleOnly = async (
      req: { ip: string },
      reply: { code(status: number): { send(): unknown } },
    ) => {
      if (!isTailscaleAddress(req.ip)) return reply.code(404).send();
    };
    app.addHook("onRequest", tailscaleOnly);
    app.post("/remote/v1/pair/request", async (req, reply) => {
      try {
        const result = this.peers.receiveRequest(req.body, req.ip, this.identity);
        return reply.code(202).send({ ok: true, requestId: result.requestId });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid pairing request." });
      }
    });
    app.post("/remote/v1/pair/accept", async (req, reply) => {
      try {
        this.peers.acceptOnInitiator(req.body, req.ip, this.identity);
        return reply.send({ ok: true });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid pairing acceptance." });
      }
    });
    app.post("/remote/v1/pair/reject", async (req, reply) => {
      try {
        const result = this.peers.receiveRejection(req.body, req.ip);
        return reply.send({ ok: true, requestId: result.requestId });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid pairing rejection." });
      }
    });
    app.post("/remote/v1/pair/commit", async (req, reply) => {
      try {
        const complete = this.peers.commitIncoming(req.body, req.ip, this.identity);
        return reply.send({ message: complete });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid pairing commit." });
      }
    });
    app.post("/remote/v1/pair/revoke", async (req, reply) => {
      try {
        const authenticated = this.peers.authenticate(req.body, req.ip);
        const payload = z
          .object({ type: z.literal("pair_revoke"), machineId: z.string() })
          .parse(authenticated.payload);
        if (payload.machineId !== authenticated.sender.machineId)
          throw new Error("Revocation identity mismatch.");
        this.peers.revoke(authenticated.sender.machineId);
        return reply.send({
          message: signRemoteMessage(this.identity, {
            ok: true,
            machineId: authenticated.sender.machineId,
          }),
        });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid peer revocation." });
      }
    });
    app.post("/remote/v1/capabilities", async (req, reply) => {
      try {
        const request = z
          .object({
            version: z.literal(1),
            sender: z.unknown(),
            issuedAt: z.number(),
            nonce: z.string(),
            payload: z.object({ type: z.literal("capabilities") }),
            signature: z.string(),
          })
          .parse(req.body);
        this.peers.authenticate(request, req.ip);
        const message = signRemoteMessage(this.identity, {
          type: "capabilities",
          machineId: this.identity.machineId,
          workspaceId: this.#workspaceId,
          workspaceReady: this.#workspaceReady(),
          models: remoteChoices(this.env),
        });
        return reply.send({ message });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid capability request." });
      }
    });
    app.post("/remote/v1/tasks", async (req, reply) => {
      let sender: ReturnType<RemotePeerStore["authenticate"]>["sender"];
      let payload: z.infer<typeof TaskEnvelope>;
      try {
        const authenticated = this.peers.authenticate(req.body, req.ip);
        sender = authenticated.sender;
        payload = TaskEnvelope.parse(authenticated.payload);
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid remote task." });
      }
      try {
        if (!this.#root || !this.#workspaceId)
          throw new Error("Shared workspace is not configured on this worker.");
        if (payload.workspaceId !== this.#workspaceId)
          throw new Error("The worker shared workspace ID does not match the request.");
        verifySharedWorkspace(this.#root);
        if (this.#tasks.has(payload.id)) throw new Error("This remote task ID was already used.");
        const workingDir = resolveSharedPath(this.#root, payload.workingDirectory);
        if (!statSync(workingDir).isDirectory())
          throw new Error("The requested shared workspace path is not a directory.");
        const choice = remoteChoices(this.env).find((item) => item.id === payload.modelId);
        if (!choice) throw new Error("The requested model is not available on this worker.");
        for (const file of [...payload.files, ...payload.reads, ...payload.intents])
          resolveSharedPath(workingDir, file);
        const record: RemoteTaskRecord = {
          id: payload.id,
          direction: "incoming",
          peerMachineId: sender.machineId,
          peerName: sender.name,
          peerAddress: req.ip,
          requesterMachineId: sender.machineId,
          requesterAgent: payload.requesterAgent,
          requesterUser: payload.requesterUser,
          modelId: choice.id,
          backend: choice.backend,
          classification: choice.classification,
          workspaceId: this.#workspaceId,
          workingDirectory: payload.workingDirectory,
          prompt: payload.prompt,
          files: payload.files,
          reads: payload.reads,
          intents: payload.intents,
          state: "checking_resources",
          requestedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          approvalEvents: [],
        };
        const item: TargetTask = { record };
        this.#tasks.set(payload.id, item);
        this.#saveTasks();
        this.#emit(
          item,
          `Remote task from ${sender.name}: ${payload.prompt}\nChecking worker resources.`,
        );
        const resources = await sampleRollingResources(() => sampleLocalResources(this.env)).catch(
          (error: unknown) => {
            this.#update(item, {
              state: "failed",
              error: error instanceof Error ? error.message : "Worker resource sampling failed.",
            });
            throw error;
          },
        );
        const state =
          needsResourceApproval(choice.classification) && overResourceThreshold(resources).length
            ? ("waiting_for_local_approval" as const)
            : ("queued" as const);
        this.#update(item, {
          state,
          resources,
          ...(state === "waiting_for_local_approval"
            ? { approvalExpiresAt: Date.now() + 5 * 60_000 }
            : {}),
        });
        if (state === "waiting_for_local_approval") {
          this.#appendApproval(
            item,
            "requested",
            "Non-open or unknown model exceeded the worker's 75% resource threshold.",
          );
          this.#appendApproval(
            item,
            "displayed",
            "A local Yes/No decision is available in this worker's Baton desktop UI.",
          );
        }
        this.#emit(
          item,
          state === "waiting_for_local_approval"
            ? "Waiting for local worker approval."
            : "Worker accepted task; starting Santaro.",
        );
        if (state === "queued") void this.#execute(item);
        return reply.code(202).send({
          message: signRemoteMessage(this.identity, {
            id: payload.id,
            state,
            resources,
            approvalExpiresAt: record.approvalExpiresAt,
          }),
        });
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : "The worker rejected this task.",
        });
      }
    });
    app.post("/remote/v1/tasks/status", async (req, reply) => {
      try {
        const authenticated = this.peers.authenticate(req.body, req.ip);
        const query = TaskIdEnvelope.parse(authenticated.payload);
        if (query.type !== "task_status")
          return reply.code(400).send({ error: "Expected a task status request." });
        const item = this.#tasks.get(query.id);
        if (
          item?.record.direction !== "incoming" ||
          item.record.peerMachineId !== authenticated.sender.machineId
        )
          return reply.code(404).send({ error: "Task not found." });
        if (item.record.santaroTaskId) {
          const claims = await readSantaroClaims();
          if (claims) {
            const taskClaims = claims.claims.filter(
              (claim) => claim.task_id === item.record.santaroTaskId,
            );
            const taskEvents = claims.events.filter(
              (event) => event.task_id === item.record.santaroTaskId,
            );
            this.#update(item, {
              claims: { ...claims, claims: taskClaims, events: taskEvents.slice(-50) },
            });
          }
        }
        return reply.send({
          message: signRemoteMessage(this.identity, this.#publicTask(item.record)),
        });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid task status request." });
      }
    });
    app.post("/remote/v1/tasks/cancel", async (req, reply) => {
      try {
        const authenticated = this.peers.authenticate(req.body, req.ip);
        const query = TaskIdEnvelope.parse(authenticated.payload);
        if (query.type !== "task_cancel")
          return reply.code(400).send({ error: "Expected a task cancellation." });
        const item = this.#tasks.get(query.id);
        if (
          item?.record.direction !== "incoming" ||
          item.record.peerMachineId !== authenticated.sender.machineId
        )
          return reply.code(404).send({ error: "Task not found." });
        await this.#cancel(item);
        return reply.send({
          message: signRemoteMessage(this.identity, this.#publicTask(item.record)),
        });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid task cancellation." });
      }
    });
  }

  #workspaceReady() {
    if (!this.#root) return false;
    try {
      verifySharedWorkspace(this.#root);
      return true;
    } catch {
      return false;
    }
  }

  async #execute(item: TargetTask) {
    if (isTerminal(item.record.state)) return;
    const workingDir = this.#root && resolveSharedPath(this.#root, item.record.workingDirectory);
    const command = santaroServer(this.env);
    if (!workingDir || !command) {
      this.#update(item, {
        state: "failed",
        error: !workingDir
          ? "Shared workspace is unavailable."
          : "Santaro router is not installed or registered on the worker.",
      });
      return;
    }
    try {
      verifySharedWorkspace(this.#root as string);
    } catch (error) {
      this.#update(item, {
        state: "failed",
        error: error instanceof Error ? error.message : "Shared workspace check failed.",
      });
      return;
    }
    this.#update(item, { state: "starting" });
    const controller = new AbortController();
    const client = new SantaroMcpClient(command, this.env);
    item.client = client;
    item.cancel = controller;
    this.#controllers.set(item.record.id, controller);
    this.#clients.set(item.record.id, client);
    try {
      await client.initialize(controller.signal);
      if (!(await this.#checkBeforeLaunch(item))) return;
      const start = mcpPayload(
        await client.callTool(
          "route_task",
          {
            prompt: item.record.prompt,
            working_dir: workingDir,
            preferred_model: santaroBackend(item.record.backend),
            async_mode: true,
            baton: { orchestrator_id: item.record.id, title: `Remote · ${item.record.modelId}` },
            files: item.record.files,
            reads: item.record.reads,
            intents: item.record.intents,
          },
          controller.signal,
        ),
      );
      if (start.status !== "accepted" || typeof start.task_id !== "string") {
        throw new Error(
          typeof start.reason === "string"
            ? start.reason
            : `Santaro could not start this task (${String(start.status ?? "unknown status")}).`,
        );
      }
      this.#update(item, { state: "running", santaroTaskId: start.task_id });
      while (!controller.signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        if (controller.signal.aborted) break;
        const status = mcpPayload(
          await client.callTool(
            "get_task_status",
            { task_id: start.task_id, verbose: true },
            controller.signal,
          ),
        );
        const state = typeof status.status === "string" ? status.status : "running";
        const rendered = JSON.stringify(status).slice(0, 256_000);
        if (["completed", "failed", "cancelled", "denied", "conflict"].includes(state)) {
          const done =
            state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "failed";
          this.#appendApproval(item, "executed", `Santaro worker ended with status ${state}.`);
          this.#update(item, {
            state: done,
            result: rendered,
            ...(done === "failed" ? { error: `Santaro task ended with status ${state}.` } : {}),
          });
          break;
        }
        if (state === "running" || state === "queued") this.#update(item, { state });
      }
      if (controller.signal.aborted && !isTerminal(item.record.state))
        this.#update(item, { state: "cancelled" });
    } catch (error) {
      if (controller.signal.aborted) this.#update(item, { state: "cancelled" });
      else
        this.#update(item, {
          state: "failed",
          error: error instanceof Error ? error.message : "Remote Santaro execution failed.",
        });
    } finally {
      client.close(controller.signal.aborted);
      this.#controllers.delete(item.record.id);
      this.#clients.delete(item.record.id);
      delete item.client;
      delete item.cancel;
    }
  }

  async #checkBeforeLaunch(item: TargetTask): Promise<boolean> {
    const current = await sampleRollingResources(() => sampleLocalResources(this.env));
    const previouslyApproved = item.record.approvalEvents.at(-1)?.event === "accepted";
    if (previouslyApproved) {
      const expiresAt = item.record.approvalExpiresAt ?? 0;
      const outcome = evaluateResourceApproval({
        decision: "yes",
        expiresAt,
        now: Date.now(),
        approvedSnapshot: item.record.resources ?? current,
        currentSnapshot: current,
      });
      if (outcome === "expired") {
        this.#appendApproval(
          item,
          "expired",
          "The one-time approval expired before Santaro started the model.",
        );
        this.#update(item, {
          state: "denied",
          error: "Local approval expired before execution; the model was not started.",
        });
        return false;
      }
      if (outcome === "reapprove") {
        this.#appendApproval(
          item,
          "reapproved",
          "Resource utilization changed by more than 5 percentage points before model start.",
        );
        this.#update(item, {
          state: "waiting_for_local_approval",
          resources: current,
          approvalExpiresAt: Date.now() + 5 * 60_000,
        });
        return false;
      }
    } else if (
      needsResourceApproval(item.record.classification) &&
      overResourceThreshold(current).length
    ) {
      this.#appendApproval(
        item,
        "requested",
        "Resource utilization rose above 75% before model start.",
      );
      this.#appendApproval(
        item,
        "displayed",
        "A local Yes/No decision is available in this worker's Baton desktop UI.",
      );
      this.#update(item, {
        state: "waiting_for_local_approval",
        resources: current,
        approvalExpiresAt: Date.now() + 5 * 60_000,
      });
      return false;
    }
    this.#update(item, { resources: current });
    return true;
  }

  async #cancel(item: TargetTask) {
    if (isTerminal(item.record.state)) return;
    const client = item.client;
    if (client && item.record.santaroTaskId) {
      try {
        await client.callTool(
          "cancel_task",
          { task_id: item.record.santaroTaskId },
          AbortSignal.timeout(1500),
        );
      } catch {
        /* process termination below still cancels the local task */
      }
    }
    item.cancel?.abort();
    client?.close(true);
    this.#update(item, { state: "cancelled" });
  }

  async #pollOutgoing() {
    for (const item of this.#tasks.values()) {
      if (item.record.direction !== "outgoing" || isTerminal(item.record.state)) continue;
      const peer = this.peers.find(item.record.peerMachineId);
      if (!peer) {
        this.#update(item, { state: "disconnected", error: "The paired worker was revoked." });
        continue;
      }
      try {
        const status = await this.#signedPost(
          peer.address,
          "/remote/v1/tasks/status",
          { type: "task_status", id: item.record.id },
          peer.identity,
        );
        const incoming = RemoteTaskSummary.safeParse(status);
        if (!incoming.success) continue;
        this.#update(item, {
          state: incoming.data.state,
          resources: incoming.data.resources,
          approvalExpiresAt: incoming.data.approvalExpiresAt,
          result: incoming.data.result,
          error: incoming.data.error,
          santaroTaskId: incoming.data.santaroTaskId,
          approvalEvents: incoming.data.approvalEvents,
          claims: incoming.data.claims,
        });
      } catch {
        // Preserve the last verified state; a later poll can recover after a transient disconnect.
      }
    }
  }

  #expireApprovals(now = Date.now()) {
    for (const item of this.#tasks.values()) {
      if (
        item.record.direction !== "incoming" ||
        item.record.state !== "waiting_for_local_approval"
      )
        continue;
      if ((item.record.approvalExpiresAt ?? Number.POSITIVE_INFINITY) > now) continue;
      this.#appendApproval(
        item,
        "expired",
        "No local decision arrived before the five-minute deadline.",
      );
      this.#update(item, {
        state: "denied",
        error: "Local approval timed out; the model was not started.",
      });
    }
  }

  async #post(address: string, path: string, envelope: unknown) {
    const response = await fetch(
      `${remoteUrl(address, Number(this.env.BATON_REMOTE_PORT ?? 7778))}${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      },
    );
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      message?: unknown;
      error?: string;
    };
    if (!response.ok) throw new Error(body.error ?? `Remote service returned ${response.status}.`);
    return { ok: body.ok ?? true, message: body.message, error: body.error };
  }

  async #signedPost(
    address: string,
    path: string,
    payload: unknown,
    expected: {
      machineId: string;
      fingerprint: string;
      name: string;
      os: string;
      arch: string;
      publicKey: string;
    },
  ) {
    const request = signRemoteMessage(this.identity, payload);
    const response = await this.#post(address, path, request);
    if (!response.message) throw new Error("The paired worker returned an unsigned response.");
    const verified = verifyRemoteMessage(response.message, { expectedPeer: expected });
    return verified.payload as Record<string, unknown>;
  }

  #publicTask(task: RemoteTaskRecord) {
    const { prompt, ...safe } = task;
    return { ...safe, promptPreview: prompt.slice(0, 800) };
  }

  #appendApproval(
    item: TargetTask,
    event: RemoteTaskRecord["approvalEvents"][number]["event"],
    detail?: string,
  ) {
    item.record.approvalEvents.push({
      at: new Date().toISOString(),
      event,
      ...(detail ? { detail } : {}),
    });
    item.record.approvalEvents = item.record.approvalEvents.slice(-64);
    this.#saveTasks();
  }

  #update(item: TargetTask, changes: Partial<RemoteTaskRecord>) {
    const previous = item.record;
    const changed = Object.entries(changes).some(
      ([key, value]) =>
        JSON.stringify(previous[key as keyof RemoteTaskRecord]) !== JSON.stringify(value),
    );
    if (!changed) return;
    item.record = { ...item.record, ...changes, updatedAt: new Date().toISOString() };
    this.#saveTasks();
    const detail = changes.result ? `\n${changes.result.slice(0, 12_000)}` : "";
    this.#emit(
      item,
      `${changes.error ?? `Remote task ${item.record.state.replaceAll("_", " ")}.`}${detail}`,
    );
  }

  #emit(item: TargetTask, text: string) {
    const id = item.record.id;
    const seq = (this.#seq.get(id) ?? 0) + 1;
    this.#seq.set(id, seq);
    const task = item.record;
    let projectPath = task.workingDirectory;
    if (this.#root) {
      try {
        projectPath = resolveSharedPath(this.#root, task.workingDirectory);
      } catch {
        /* Keep the safe relative path in the event. */
      }
    }
    const event: BatonEvent = {
      id: `remote-task:${id}:${seq}`,
      sessionId: `santaro-orchestrator:${id}`,
      agent: eventAgent(task.backend),
      projectPath,
      ts: new Date().toISOString(),
      seq,
      kind: task.state === "completed" || task.state === "failed" ? "reply" : "system",
      text: `${text}${task.resources ? `\nWorker resources: ${task.resources.metrics.map((metric) => `${metric.label} ${metric.utilizationPercent.toFixed(1)}%`).join(", ")}.` : ""}`,
      meta: {
        model: task.modelId,
        status: task.state,
        santaro: { role: "orchestrator", title: `Remote · ${task.modelId}` },
        remote: {
          direction: task.direction,
          worker: task.peerName,
          workerMachineId: task.peerMachineId,
          requester: task.requesterAgent,
          classification: task.classification,
          workspaceId: task.workspaceId,
          approval: task.approvalEvents.at(-1)?.event ?? "not_required",
          locks: task.claims?.claims ?? [],
        },
      },
    };
    this.sessions.observe([event]);
  }

  #loadTasks() {
    try {
      const saved = SavedTasks.parse(JSON.parse(readFileSync(this.#taskFile, "utf8")));
      for (const raw of saved.tasks) {
        const task = [
          "waiting_for_worker",
          "checking_resources",
          "waiting_for_local_approval",
          "queued",
          "starting",
          "running",
        ].includes(raw.state)
          ? {
              ...raw,
              state: "disconnected" as const,
              error: "Baton restarted; active remote tasks are never resumed automatically.",
              approvalExpiresAt: undefined,
            }
          : raw;
        this.#tasks.set(task.id, { record: task });
      }
      this.#saveTasks();
      for (const item of this.#tasks.values())
        this.#emit(item, `Restored remote task as ${item.record.state.replaceAll("_", " ")}.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error(
          `Saved remote task state is invalid; refusing to resume work: ${String(error)}`,
        );
    }
  }

  #saveTasks() {
    mkdirSync(dirname(this.#taskFile), { recursive: true });
    const temporary = `${this.#taskFile}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      JSON.stringify({ version: 1, tasks: [...this.#tasks.values()].map((item) => item.record) }),
      { mode: 0o600, flush: true },
    );
    renameSync(temporary, this.#taskFile);
  }
}

function isTerminal(state: RemoteTaskRecord["state"]) {
  // A disconnected outgoing task can be reconciled from its worker after reconnect.
  return ["completed", "failed", "cancelled", "denied"].includes(state);
}
