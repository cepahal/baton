import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { type BatonEvent, SantaroClaims } from "@baton/core";
import Fastify, { type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import { z } from "zod";
import { availableAgentChoices } from "./agent-catalog.js";
import type { AgentCommand } from "./agentlink.js";
import { isDirectLoopback } from "./auth.js";
import { santaroServer } from "./delegation.js";
import type { BatonApp } from "./handoff-routes.js";
import type { LocalSessions } from "./local-sessions.js";
import { type Notifier, osNotify } from "./notify.js";
import { SlidingWindowLimiter } from "./rate-limit.js";
import {
  loadMachineIdentity,
  type MachineIdentity,
  type PublicMachineIdentity as PublicIdentity,
  signRemoteMessage,
  verifyRemoteMessage,
} from "./remote-identity.js";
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
import {
  resolveSharedPathAsync,
  sharedWorkspaceIdAsync,
  verifySharedWorkspaceAsync,
  withTimeout,
} from "./shared-workspace-async.js";
import { isTailscaleAddress, readTailscaleStatus, type TailnetStatus } from "./tailscale.js";
import {
  loadVersioned,
  parseRecords,
  saveVersioned,
  type VersionedSpec,
} from "./versioned-file.js";
import {
  applyPushed,
  bundleForPull,
  checkoutPulled,
  MAX_BUNDLE_BYTES,
  MAX_PATCH_BYTES,
  mirrorHead,
  relativeWorkspacePath,
  removeTaskTree,
  taskPatch,
} from "./workspace-sync.js";

/** Spoken by `/remote/v1/hello`; bump when remote machines of different builds can no longer talk. */
export const REMOTE_PROTOCOL_VERSION = 1;
const MAX_KEPT_TERMINAL_TASKS = 200;
const MAX_PENDING_PAIR_REQUESTS_PER_MINUTE = 5;
/** Per source address, across every /remote/v1 route (task polling is a few per second at most). */
const MAX_REMOTE_REQUESTS_PER_MINUTE = 300;
/** A peer's reply is never larger than this; a bigger body is refused rather than buffered. */
export const MAX_RESPONSE_BYTES = 1_000_000;

const Backend = z.enum(["claude-code", "codex", "antigravity", "opencode", "local"]);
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
  /** Admin-workspace mode: the branch the admin put this task's changes on, or why not. */
  integration: z.string().max(2000).optional(),
  result: z.string().max(256_000).optional(),
  error: z.string().max(4000).optional(),
});
type RemoteTaskRecord = z.infer<typeof RemoteTask>;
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
const PullEnvelope = z.object({
  type: z.literal("workspace_pull"),
  path: z.string().min(1).max(2048),
  have: z.string().max(64).optional(),
});
const PullReply = z.object({
  repo: z.string().max(2048),
  commit: z.string().regex(/^[0-9a-f]{40,64}$/),
  bundle: z.string(),
});
const PushEnvelope = z.object({
  type: z.literal("workspace_push"),
  taskId: z.uuid(),
  repo: z.string().max(2048),
  base: z.string().regex(/^[0-9a-f]{40,64}$/),
  patch: z.string().max(MAX_PATCH_BYTES),
  message: z.string().max(4000),
});
const TaskIdEnvelope = z.object({ type: z.enum(["task_status", "task_cancel"]), id: z.uuid() });
/** A Tailscale StableNodeID such as `n7nRw1xH7J11CNTRL`; it must still match an online peer. */
const PairId = z.object({ id: z.string().min(1).max(256) });
const Hello = z.object({ baton: z.literal(true), protocol: z.number().int() });
const Approval = z.object({ decision: z.enum(["yes", "no"]) });

type RemoteChoice = {
  id: string;
  label: string;
  backend: z.infer<typeof Backend>;
  classification: "open" | "non-open" | "unknown";
  efforts: string[];
};
/**
 * The remote tasks file. Version 0 was the bare `{ version: 1, tasks }` object
 * with a hard 256 cap. Tasks are checked one by one, so one bad record never
 * stops the daemon, and finished tasks are pruned to the newest 200.
 */
export const REMOTE_TASKS_FILE: VersionedSpec<RemoteTaskRecord[]> = {
  what: "remote tasks",
  version: 1,
  migrations: [(data) => (isRecord(data) && "tasks" in data ? data.tasks : data)],
  parse(data) {
    const parsed = parseRecords(RemoteTask, Number.POSITIVE_INFINITY)(data);
    return parsed && { value: pruneTasks(parsed.value), dropped: parsed.dropped };
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keeps every unfinished task and only the newest finished ones. */
export function pruneTasks(tasks: RemoteTaskRecord[], keep = MAX_KEPT_TERMINAL_TASKS) {
  const finished = tasks
    .filter((task) => isTerminal(task.state))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, keep);
  const kept = new Set(finished.map((task) => task.id));
  return tasks.filter((task) => !isTerminal(task.state) || kept.has(task.id));
}

type TargetTask = { record: RemoteTaskRecord; client?: SantaroClient; cancel?: AbortController };

function santaroBackend(backend: z.infer<typeof Backend>): string {
  return backend === "claude-code" ? "claude" : backend === "antigravity" ? "agy" : backend;
}

export function remoteChoices(env: NodeJS.ProcessEnv = process.env): RemoteChoice[] {
  if (!santaroServer(env)) return [];
  // A CLI that isn't installed here is listed as unavailable; never advertise it as runnable.
  const found = availableAgentChoices(env).filter((choice) => choice.available);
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
  // Santaro's run_local drives this machine's own local model (Ollama, LM Studio, …).
  candidates.push({
    backend: "local",
    label: "Local model · Santaro run_local",
    efforts: ["default"],
  });
  const configuredChoices: RemoteChoice[] = candidates
    .filter(({ backend }) => backend === "local" || providers.has(backend))
    .map(({ backend, label, efforts }) => {
      const id = `remote:${backend}`;
      const configured = classifications[id] ?? classifications[`${backend}:default`];
      const classification =
        configured === "open" || configured === "non-open" ? configured : "unknown";
      return { id, label, backend, classification, efforts };
    });
  // Each concrete model this machine knows for a backend Santaro can route to by name.
  const namedChoices: RemoteChoice[] = [];
  for (const choice of found) {
    if (!choice.model) continue;
    if (
      choice.backend !== "claude-code" &&
      choice.backend !== "codex" &&
      choice.backend !== "opencode"
    ) {
      continue;
    }
    const id = `remote:${choice.backend}:${choice.model}`;
    const configured = classifications[id] ?? classifications[choice.id];
    namedChoices.push({
      id,
      label: `${choice.label} · via Santaro`,
      backend: choice.backend,
      classification: configured === "open" || configured === "non-open" ? configured : "unknown",
      efforts: ["default"],
    });
  }
  return [...configuredChoices, ...namedChoices];
}

/** The model name in a `remote:<backend>:<model>` id, or undefined for `remote:<backend>`. */
export function remoteModelName(modelId: string): string | undefined {
  const match = /^remote:[^:]+:(.+)$/.exec(modelId);
  return match?.[1];
}

/** Reads a JSON body of at most `max` bytes; rejects (without buffering the rest) when it is larger. */
async function readJsonBounded(response: Response, max: number): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => {});
    throw new Error("The response is too large.");
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error("The response is too large.");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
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

export type RemoteComputeOptions = {
  /** Shows the OS notification for a new incoming pairing request. */
  notify?: Notifier;
  /** Where the local viewer is, for the notification. */
  viewerUrl?: () => string;
  /** Reads Tailscale's status; replaceable in tests. */
  tailnet?: (env: NodeJS.ProcessEnv) => Promise<TailnetStatus>;
  /** Calls a paired or candidate peer; replaceable in tests. */
  fetch?: typeof fetch;
  /** The clock for retry throttling; replaceable in tests. */
  now?: () => number;
  /** Starts the Tailscale listener (default: `server.listen` on the address); replaceable in tests. */
  listen?: (server: FastifyInstance, address: string, port: number) => Promise<unknown>;
  /** Starts the Santaro MCP client for a task; replaceable in tests. */
  santaroClient?: (command: AgentCommand, env: NodeJS.ProcessEnv) => SantaroClient;
  /** Measures this machine's resources (default: a rolling local sample); replaceable in tests. */
  sampleResources?: () => Promise<ResourceSnapshot>;
};

/** What a remote task needs from the Santaro MCP client. */
export type SantaroClient = Pick<SantaroMcpClient, "initialize" | "callTool" | "close">;

const EMPTY_TAILNET: TailnetStatus = { running: false, peers: [] };
const REFRESH_MS = 5000;
const HELLO_TTL_MS = 20_000;

/**
 * The opt-in shared-compute service (`baton start --remote`). Its remote
 * listener binds only to a local Tailscale address. Every remote request is
 * identity-signed and paired-peer checked.
 */
export class RemoteCompute {
  readonly #tasks = new Map<string, TargetTask>();
  readonly #controllers = new Map<string, AbortController>();
  readonly #clients = new Map<string, SantaroClient>();
  readonly #root: string | undefined;
  /** Admin-workspace mode: the admin's machine ID when this machine follows one. */
  readonly #admin: string | undefined;
  readonly #isAdmin: boolean;
  readonly #taskFile: string;
  readonly #pairLimiter = new SlidingWindowLimiter(MAX_PENDING_PAIR_REQUESTS_PER_MINUTE, 60_000);
  readonly #requestLimiter = new SlidingWindowLimiter(MAX_REMOTE_REQUESTS_PER_MINUTE, 60_000);
  readonly #hello = new Map<string, { runsBaton: boolean; at: number }>();
  #workspaceId: string | undefined;
  #remoteServer: FastifyInstance | undefined;
  #boundAddress: string | undefined;
  #lastBind?: { address: string; at: number };
  #poller?: ReturnType<typeof setInterval>;
  #background?: ReturnType<typeof setInterval>;
  #refreshing = false;
  #closed = false;
  #seq = new Map<string, number>();
  #tailnet: TailnetStatus = EMPTY_TAILNET;
  #lastWorkspace: Record<string, unknown> = { configured: false, ready: false };
  #lastWorkspaceAt = 0;
  #savingTasks = false;
  #taskChain: Promise<void> = Promise.resolve();

  private constructor(
    readonly stateDir: string,
    readonly sessions: LocalSessions,
    readonly logger: Logger,
    readonly env: NodeJS.ProcessEnv,
    readonly identity: MachineIdentity,
    readonly peers: RemotePeerStore,
    restored: RemoteTaskRecord[],
    readonly options: RemoteComputeOptions,
  ) {
    this.#admin = env.BATON_WORKSPACE_ADMIN?.trim() || undefined;
    this.#isAdmin = env.BATON_WORKSPACE_ROLE === "admin";
    // A follower's root is its local mirror of the admin's repositories.
    this.#root =
      env.BATON_SHARED_WORKSPACE_ROOT?.trim() ||
      (this.#admin ? join(stateDir, "workspace-mirror") : undefined);
    this.#taskFile = join(stateDir, "remote-tasks.json");
    this.#lastWorkspace = { configured: this.#root !== undefined, ready: false };
    this.#restoreTasks(restored);
  }

  /**
   * Loads the machine identity, the paired peers and the saved tasks. If any of
   * them cannot be loaded, shared compute stays off (and says why in the log);
   * the rest of the daemon is unaffected.
   */
  static async create(
    stateDir: string,
    sessions: LocalSessions,
    logger: Logger,
    env: NodeJS.ProcessEnv = process.env,
    options: RemoteComputeOptions = {},
  ): Promise<RemoteCompute | undefined> {
    try {
      const identity = loadMachineIdentity(join(stateDir, "remote-machine-identity.json"));
      const peers = await RemotePeerStore.load(join(stateDir, "remote-peers.json"), logger);
      const tasks =
        (await loadVersioned(join(stateDir, "remote-tasks.json"), REMOTE_TASKS_FILE, logger)) ?? [];
      return new RemoteCompute(stateDir, sessions, logger, env, identity, peers, tasks, options);
    } catch (error) {
      logger.error(
        { error },
        "shared compute could not load its saved state and is disabled; the rest of Baton is unaffected",
      );
      return undefined;
    }
  }

  async start() {
    if (this.#root !== undefined) {
      try {
        this.#workspaceId = await this.#readWorkspaceId(this.#root);
      } catch (error) {
        this.logger.warn({ error }, "could not read the shared workspace root");
      }
    }
    await this.#refreshTailnet();
    await this.#syncListener();
    void this.#refreshWorkspace();
    this.#poller = setInterval(() => {
      this.#expireApprovals();
      void this.#pollOutgoing();
    }, 2500);
    this.#poller.unref();
    this.#background = setInterval(() => void this.#refresh(), REFRESH_MS);
    this.#background.unref();
  }

  async close() {
    this.#closed = true;
    if (this.#poller) clearInterval(this.#poller);
    if (this.#background) clearInterval(this.#background);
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
    await this.#taskChain;
    await this.peers.flush();
  }

  #now() {
    return (this.options.now ?? Date.now)();
  }

  #port() {
    const port = Number(this.env.BATON_REMOTE_PORT ?? 7778);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("BATON_REMOTE_PORT must be a valid port.");
    return port;
  }

  async #refreshTailnet() {
    this.#tailnet = await (this.options.tailnet ?? readTailscaleStatus)(this.env);
  }

  /** In admin mode every machine names the workspace after its admin, so no ID needs typing. */
  async #readWorkspaceId(root: string) {
    if (this.#isAdmin) return `admin:${this.identity.machineId}`;
    if (this.#admin) {
      await mkdir(root, { recursive: true });
      return `admin:${this.#admin}`;
    }
    return sharedWorkspaceIdAsync(root, this.env.BATON_SHARED_WORKSPACE_ID);
  }

  /** Probes the shared workspace in the background; `status()` only ever reads the result. */
  async #refreshWorkspace() {
    const root = this.#root;
    if (!root) return;
    this.#lastWorkspaceAt = Date.now();
    try {
      this.#workspaceId ??= await this.#readWorkspaceId(root);
      this.#lastWorkspace = {
        configured: true,
        ready: true,
        ...(await verifySharedWorkspaceAsync(root)),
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

  /** Runs one background pass now (the interval does this every few seconds; tests call it directly). */
  refreshNow(): Promise<void> {
    return this.#refresh();
  }

  /** One background pass: Tailscale, listener, peer addresses, revoke notices, hello probes, workspace. */
  async #refresh() {
    if (this.#refreshing || this.#closed) return;
    this.#refreshing = true;
    try {
      await this.#refreshTailnet();
      await this.#syncListener();
      this.#followPeers();
      await Promise.all([
        this.#retryRevokes(),
        this.#probeHello(),
        Date.now() - this.#lastWorkspaceAt > 10_000 ? this.#refreshWorkspace() : undefined,
      ]);
    } catch (error) {
      this.logger.warn({ error }, "shared compute background refresh failed");
    } finally {
      this.#refreshing = false;
    }
  }

  /** Binds the listener once a Tailscale address exists, and moves it when the address changes. */
  async #syncListener() {
    if (this.#closed) return;
    const address = this.#tailnet.running
      ? this.#tailnet.self?.addresses.find((item) => isTailscaleAddress(item))
      : undefined;
    if (!address || address === this.#boundAddress) return;
    const now = this.#now();
    if (this.#lastBind?.address === address && now - this.#lastBind.at < 15_000) return;
    this.#lastBind = { address, at: now };
    const previous = this.#remoteServer;
    const server = Fastify({ logger: false, bodyLimit: 1_000_000 });
    this.registerRemoteRoutes(server);
    try {
      if (previous) {
        this.#remoteServer = undefined;
        this.#boundAddress = undefined;
        await previous.close();
      }
      const port = this.#port();
      await (this.options.listen ?? ((s, host, p) => s.listen({ host, port: p })))(
        server,
        address,
        port,
      );
      this.#remoteServer = server;
      this.#boundAddress = address;
      this.logger.info(
        { address, port, workspaceConfigured: this.#root !== undefined },
        "remote compute listener bound to the Tailscale interface",
      );
    } catch (error) {
      await server.close().catch(() => {});
      this.logger.warn({ error, address }, "could not start the Tailscale remote compute listener");
    }
  }

  /** A paired machine keeps its identity when Tailscale gives it a new address; follow it by node ID. */
  #followPeers() {
    if (!this.#tailnet.running || !this.#tailnet.peers.length) return;
    for (const peer of this.peers.snapshot().peers) {
      const node =
        (peer.tailnetId
          ? this.#tailnet.peers.find((item) => item.id === peer.tailnetId)
          : undefined) ?? this.#tailnet.peers.find((item) => item.addresses.includes(peer.address));
      if (!node) continue;
      const address = node.addresses.includes(peer.address) ? peer.address : node.addresses[0];
      this.peers.updatePeerLocation(peer.identity.machineId, {
        ...(address ? { address } : {}),
        tailnetId: node.id,
      });
    }
  }

  /** Delivers revoke notices queued while the other machine was unreachable. */
  async #retryRevokes() {
    for (const notice of this.peers.revokeQueue()) {
      const node = this.#tailnet.peers.find((item) => item.addresses.includes(notice.address));
      if (!node?.online) continue;
      await this.#sendRevoke(notice);
    }
  }

  async #sendRevoke(notice: { machineId: string; address: string; identity: PublicIdentity }) {
    try {
      await this.#signedPost(
        notice.address,
        "/remote/v1/pair/revoke",
        { type: "pair_revoke", machineId: this.identity.machineId },
        notice.identity,
      );
    } catch (error) {
      // The other side already forgot us: nothing left to tell it.
      if (!(error instanceof Error && error.message.includes("not paired with Baton")))
        return false;
    }
    this.peers.completeRevoke(notice.machineId);
    return true;
  }

  /** Asks every online, unpaired Tailscale machine whether it runs Baton (unauthenticated hello). */
  async #probeHello() {
    if (!this.#tailnet.running) return;
    const now = Date.now();
    const candidates = this.#tailnet.peers
      .filter((peer) => peer.online && peer.addresses.length > 0)
      .filter((peer) => now - (this.#hello.get(peer.id)?.at ?? 0) > HELLO_TTL_MS)
      .slice(0, 32);
    await Promise.all(
      candidates.map(async (peer) => {
        const address = peer.addresses.find(isTailscaleAddress);
        let runsBaton = false;
        if (address) {
          try {
            const response = await (this.options.fetch ?? fetch)(
              `${remoteUrl(address, this.#port())}/remote/v1/hello`,
              { signal: AbortSignal.timeout(1500), redirect: "error" },
            );
            const body = Hello.safeParse(await response.json().catch(() => undefined));
            runsBaton = response.ok && body.success;
          } catch {
            runsBaton = false;
          }
        }
        this.#hello.set(peer.id, { runsBaton, at: Date.now() });
      }),
    );
  }

  /** Cached view: never touches Tailscale or the shared workspace itself. */
  status(): Record<string, unknown> {
    const tailnet = this.#tailnet;
    const paired = this.peers.snapshot();
    const pairedAddresses = new Set(paired.peers.map((item) => item.address));
    const pairedIds = new Set(
      paired.peers.flatMap((item) => (item.tailnetId ? [item.tailnetId] : [])),
    );
    return {
      enabled: true,
      identity: (() => {
        const { privateKey: _privateKey, ...publicIdentity } = this.identity;
        return publicIdentity;
      })(),
      tailnet: {
        ...tailnet,
        peers: tailnet.peers.map((peer) => ({
          ...peer,
          paired: pairedIds.has(peer.id) || peer.addresses.some((a) => pairedAddresses.has(a)),
          runsBaton: this.#hello.get(peer.id)?.runsBaton ?? null,
        })),
      },
      peers: paired,
      workspace: {
        ...this.#lastWorkspace,
        mode: this.#isAdmin ? "admin" : this.#admin ? "follower" : this.#root ? "mounted" : "none",
        ...(this.#admin ? { admin: this.#admin } : {}),
      },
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
      await this.#refreshTailnet();
      const tailnet = this.#tailnet;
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
      // Local revocation is effective immediately. The signed notice is queued and retried
      // until the peer is reachable, so it cannot keep believing it is still paired.
      this.peers.queueRevoke(peer);
      const remoteNotified = await this.#sendRevoke({
        machineId: peer.identity.machineId,
        address: peer.address,
        identity: peer.identity,
      });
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
        await verifySharedWorkspaceAsync(this.#root);
        if (body.data.workspaceId !== this.#workspaceId)
          return reply.code(409).send({
            error: "The workspace ID does not match this machine's mounted shared workspace.",
          });
        if (this.#admin) relativeWorkspacePath(body.data.workingDirectory);
        else await resolveSharedPathAsync(this.#root, body.data.workingDirectory);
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
      // Claim the task before awaiting: a second click (or request) now sees "starting" and gets a 409.
      this.#update(item, { state: "starting" });
      let current: ResourceSnapshot;
      try {
        current = await this.#sample();
      } catch (error) {
        this.#update(item, {
          state: "waiting_for_local_approval",
          error: error instanceof Error ? error.message : "Resource sampling failed.",
        });
        return reply.code(503).send({ error: "Could not measure this machine's resources." });
      }
      if (stateOf(item) !== "starting")
        return reply.code(409).send({ error: "This task changed while it was being approved." });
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

  /** The Tailscale-facing routes; public so tests can drive them without a Tailscale interface. */
  registerRemoteRoutes(app: FastifyInstance) {
    const tailscaleOnly = async (
      req: { ip: string },
      reply: { code(status: number): { send(): unknown } },
    ) => {
      if (!isTailscaleAddress(req.ip)) return reply.code(404).send();
    };
    app.addHook("onRequest", tailscaleOnly);
    // Every route is limited per source address, before any signature or disk work.
    app.addHook("onRequest", async (req, reply) => {
      if (!this.#requestLimiter.allow(req.ip, this.#now()))
        return reply.code(429).send({ error: "Too many requests; slow down." });
    });
    // Says only that Baton is here, so the pairing list can show which Tailscale machines run it.
    app.get("/remote/v1/hello", async () => ({ baton: true, protocol: REMOTE_PROTOCOL_VERSION }));
    app.post("/remote/v1/pair/request", async (req, reply) => {
      if (!this.#pairLimiter.allow(req.ip, this.#now()))
        return reply.code(429).send({ error: "Too many pairing requests; try again in a minute." });
      try {
        const result = this.peers.receiveRequest(req.body, req.ip, this.identity);
        void this.#notifyPairing(result.requestId, result.name, result.repair);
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
        const complete = this.peers.commitIncoming(
          req.body,
          req.ip,
          this.identity,
          this.#now(),
          this.#tailnet.peers,
        );
        return reply.send({ message: complete });
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : "Invalid pairing commit." });
      }
    });
    app.post("/remote/v1/pair/revoke", async (req, reply) => {
      try {
        const authenticated = this.peers.authenticate(
          req.body,
          req.ip,
          this.#now(),
          this.#tailnet.peers,
        );
        const payload = z
          .object({ type: z.literal("pair_revoke"), machineId: z.string() })
          .parse(authenticated.payload);
        if (payload.machineId !== authenticated.sender.machineId)
          throw new Error("Revocation identity mismatch.");
        this.peers.revoke(authenticated.sender.machineId);
        this.peers.completeRevoke(authenticated.sender.machineId);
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
        this.peers.authenticate(request, req.ip, this.#now(), this.#tailnet.peers);
        const message = signRemoteMessage(this.identity, {
          type: "capabilities",
          machineId: this.identity.machineId,
          workspaceId: this.#workspaceId,
          workspaceReady: this.#lastWorkspace.ready === true,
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
        const authenticated = this.peers.authenticate(
          req.body,
          req.ip,
          this.#now(),
          this.#tailnet.peers,
        );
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
        await verifySharedWorkspaceAsync(this.#root);
        if (this.#tasks.has(payload.id)) throw new Error("This remote task ID was already used.");
        if (this.#admin) {
          // Followers pull the folder from the admin when the task starts.
          relativeWorkspacePath(payload.workingDirectory);
        } else {
          const workingDir = await resolveSharedPathAsync(this.#root, payload.workingDirectory);
          if (
            !(
              await withTimeout(stat(workingDir), 5000, "Reading the workspace folder")
            ).isDirectory()
          )
            throw new Error("The requested shared workspace path is not a directory.");
          for (const file of [...payload.files, ...payload.reads, ...payload.intents])
            await resolveSharedPathAsync(workingDir, file);
        }
        const choice = remoteChoices(this.env).find((item) => item.id === payload.modelId);
        if (!choice) throw new Error("The requested model is not available on this worker.");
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
        const resources = await this.#sample().catch((error: unknown) => {
          this.#update(item, {
            state: "failed",
            error: error instanceof Error ? error.message : "Worker resource sampling failed.",
          });
          throw error;
        });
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
    app.post("/remote/v1/workspace/pull", async (req, reply) => {
      try {
        const { payload } = this.peers.authenticate(
          req.body,
          req.ip,
          this.#now(),
          this.#tailnet.peers,
        );
        const pull = PullEnvelope.parse(payload);
        if (!this.#isAdmin || !this.#root)
          return reply.code(409).send({ error: "This machine is not the workspace admin." });
        const pulled = await bundleForPull(this.#root, pull.path, pull.have);
        return reply.send({ message: signRemoteMessage(this.identity, pulled) });
      } catch (error) {
        return reply
          .code(409)
          .send({ error: error instanceof Error ? error.message : "Invalid pull request." });
      }
    });
    app.post(
      "/remote/v1/workspace/push",
      { bodyLimit: Math.ceil(MAX_PATCH_BYTES * 1.4) + 65_536 },
      async (req, reply) => {
        try {
          const { payload, sender } = this.peers.authenticate(
            req.body,
            req.ip,
            this.#now(),
            this.#tailnet.peers,
          );
          const push = PushEnvelope.parse(payload);
          if (!this.#isAdmin || !this.#root)
            return reply.code(409).send({ error: "This machine is not the workspace admin." });
          const result = await applyPushed(
            this.#root,
            push.repo,
            push.base,
            push.patch,
            push.taskId,
            `${push.message}\n\nFrom ${sender.name} via Baton shared compute.`,
          );
          return reply.send({
            message: signRemoteMessage(
              this.identity,
              "reason" in result
                ? { reason: result.reason }
                : { branch: result.branch, commit: result.commit },
            ),
          });
        } catch (error) {
          return reply
            .code(409)
            .send({ error: error instanceof Error ? error.message : "Invalid push." });
        }
      },
    );
    app.post("/remote/v1/tasks/status", async (req, reply) => {
      try {
        const authenticated = this.peers.authenticate(
          req.body,
          req.ip,
          this.#now(),
          this.#tailnet.peers,
        );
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
        const authenticated = this.peers.authenticate(
          req.body,
          req.ip,
          this.#now(),
          this.#tailnet.peers,
        );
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

  async #notifyPairing(requestId: string, name: string, repair: boolean) {
    const code = this.peers.snapshot().pending.find((item) => item.id === requestId)?.code;
    try {
      await (this.options.notify ?? osNotify)({
        title: repair ? `${name} wants to pair again` : `${name} wants to pair with Baton`,
        body: `Shared compute pairing request${code ? ` · code ${code}` : ""}. Open Baton to compare the code and accept.`,
        url: this.options.viewerUrl?.() ?? "http://127.0.0.1:7777",
      });
    } catch (error) {
      this.logger.debug({ error }, "could not show the pairing notification");
    }
  }

  async #execute(item: TargetTask) {
    // Already running (or being started) for this task: never launch a second model.
    if (item.client || item.cancel || this.#controllers.has(item.record.id)) return;
    if (isTerminal(item.record.state)) return;
    const controller = new AbortController();
    item.cancel = controller;
    this.#controllers.set(item.record.id, controller);
    let pulled: { repo: string; commit: string } | undefined;
    let workingDir: string | undefined;
    if (this.#admin && this.#root) {
      try {
        const sync = await this.#pullFromAdmin(item);
        pulled = sync;
        workingDir = sync.workingDir;
      } catch (error) {
        this.#release(item);
        this.#update(item, {
          state: "failed",
          error: `Could not pull from the admin machine: ${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      }
    } else {
      workingDir = await (this.#root
        ? resolveSharedPathAsync(this.#root, item.record.workingDirectory).catch(() => undefined)
        : undefined);
    }
    const command = santaroServer(this.env);
    if (!workingDir || !command) {
      this.#release(item);
      this.#update(item, {
        state: "failed",
        error: !workingDir
          ? "Shared workspace is unavailable."
          : "Santaro router is not installed or registered on the worker.",
      });
      return;
    }
    try {
      await verifySharedWorkspaceAsync(this.#root as string);
    } catch (error) {
      this.#release(item);
      this.#update(item, {
        state: "failed",
        error: error instanceof Error ? error.message : "Shared workspace check failed.",
      });
      return;
    }
    if (controller.signal.aborted || isTerminal(item.record.state)) {
      this.#release(item);
      return;
    }
    this.#update(item, { state: "starting" });
    const client = (this.options.santaroClient ?? ((c, e) => new SantaroMcpClient(c, e)))(
      command,
      this.env,
    );
    item.client = client;
    this.#clients.set(item.record.id, client);
    try {
      await client.initialize(controller.signal);
      if (!(await this.#checkBeforeLaunch(item))) return;
      const baton = { orchestrator_id: item.record.id, title: `Remote · ${item.record.modelId}` };
      const start = mcpPayload(
        item.record.backend === "local"
          ? await client.callTool(
              "run_local",
              {
                goal: item.record.prompt,
                working_dir: workingDir,
                async_mode: true,
                baton,
              },
              controller.signal,
            )
          : await client.callTool(
              "route_task",
              {
                prompt: item.record.prompt,
                working_dir: workingDir,
                preferred_model: santaroBackend(item.record.backend),
                ...(remoteModelName(item.record.modelId)
                  ? { model_name: remoteModelName(item.record.modelId) }
                  : {}),
                async_mode: true,
                baton,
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
      if (pulled && item.record.state === "completed") await this.#pushToAdmin(item, pulled);
    } catch (error) {
      if (controller.signal.aborted) this.#update(item, { state: "cancelled" });
      else
        this.#update(item, {
          state: "failed",
          error: error instanceof Error ? error.message : "Remote Santaro execution failed.",
        });
    } finally {
      client.close(controller.signal.aborted);
      this.#release(item);
      if (pulled && this.#root)
        await removeTaskTree(this.#root, pulled.repo, item.record.id).catch(() => undefined);
    }
  }

  /** Follower: fetch the task's folder from the admin into a fresh worktree. */
  async #pullFromAdmin(item: TargetTask) {
    const root = this.#root as string;
    const admin = this.peers.find(this.#admin as string);
    if (!admin) throw new Error("the admin machine is not paired with this one.");
    const path = relativeWorkspacePath(item.record.workingDirectory);
    const repoGuess = path.split("/")[0] ?? "";
    const have = await mirrorHead(root, repoGuess).catch(() => undefined);
    this.#emit(item, `Pulling ${path} from ${admin.identity.name}.`);
    const reply = PullReply.parse(
      await this.#signedPost(
        admin.address,
        "/remote/v1/workspace/pull",
        { type: "workspace_pull", path, ...(have ? { have } : {}) },
        admin.identity,
        { maxBytes: Math.ceil(MAX_BUNDLE_BYTES * 1.4) + 65_536, timeoutMs: 300_000 },
      ),
    );
    const tree = await checkoutPulled(root, reply, item.record.id);
    const sub = path.slice(reply.repo.length).replace(/^\/+/, "");
    return { repo: reply.repo, commit: reply.commit, workingDir: sub ? join(tree, sub) : tree };
  }

  /** Follower: send the task's changes back; the admin puts them on a branch. */
  async #pushToAdmin(item: TargetTask, pulled: { repo: string; commit: string }) {
    const admin = this.peers.find(this.#admin as string);
    if (!admin || !this.#root) return;
    try {
      const tree = join(this.#root, ".baton-tasks", item.record.id);
      const patch = await taskPatch(tree, pulled.commit);
      if (!patch.trim()) {
        this.#update(item, { integration: "No file changes to send back." });
        return;
      }
      const result = await this.#signedPost(
        admin.address,
        "/remote/v1/workspace/push",
        {
          type: "workspace_push",
          taskId: item.record.id,
          repo: pulled.repo,
          base: pulled.commit,
          patch,
          message: `Remote task ${item.record.id.slice(0, 8)}: ${item.record.prompt.slice(0, 200)}`,
        },
        admin.identity,
        { timeoutMs: 120_000 },
      );
      const branch = typeof result.branch === "string" ? result.branch : undefined;
      this.#update(item, {
        integration: branch
          ? `Changes are on branch ${branch} on ${admin.identity.name}.`
          : `The admin did not accept the changes: ${String(result.reason ?? "unknown reason")}`,
      });
      this.#emit(item, item.record.integration ?? "");
    } catch (error) {
      this.#update(item, {
        integration: `Could not send changes to the admin: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  #sample(): Promise<ResourceSnapshot> {
    return (
      this.options.sampleResources?.() ??
      sampleRollingResources(() => sampleLocalResources(this.env))
    );
  }

  #release(item: TargetTask) {
    this.#controllers.delete(item.record.id);
    this.#clients.delete(item.record.id);
    delete item.client;
    delete item.cancel;
  }

  async #checkBeforeLaunch(item: TargetTask): Promise<boolean> {
    const current = await this.#sample();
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

  async #post(
    address: string,
    path: string,
    envelope: unknown,
    limits: { maxBytes?: number; timeoutMs?: number } = {},
  ) {
    const response = await (this.options.fetch ?? fetch)(
      `${remoteUrl(address, Number(this.env.BATON_REMOTE_PORT ?? 7778))}${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(limits.timeoutMs ?? 5000),
        redirect: "error",
      },
    );
    const body = (await readJsonBounded(response, limits.maxBytes ?? MAX_RESPONSE_BYTES).catch(
      () => ({}),
    )) as {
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
    limits: { maxBytes?: number; timeoutMs?: number } = {},
  ) {
    const request = signRemoteMessage(this.identity, payload);
    const response = await this.#post(address, path, request, limits);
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
    // Lexical only: the path was validated when the task arrived, and this runs on every state change.
    const projectPath = this.#root
      ? resolve(this.#root, task.workingDirectory)
      : task.workingDirectory;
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

  #restoreTasks(records: RemoteTaskRecord[]) {
    const interrupted: TargetTask[] = [];
    for (const raw of records) {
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
      const item: TargetTask = { record: task };
      this.#tasks.set(task.id, item);
      if (task !== raw) interrupted.push(item);
    }
    this.#saveTasks();
    // Only tasks this restart cut off are news; the finished history stays quiet.
    for (const item of interrupted)
      this.#emit(item, `Restored remote task as ${item.record.state.replaceAll("_", " ")}.`);
  }

  #saveTasks() {
    if (this.#savingTasks) return;
    this.#savingTasks = true;
    this.#taskChain = this.#taskChain.then(async () => {
      this.#savingTasks = false;
      const kept = pruneTasks([...this.#tasks.values()].map((item) => item.record));
      const keptIds = new Set(kept.map((task) => task.id));
      for (const id of this.#tasks.keys()) if (!keptIds.has(id)) this.#tasks.delete(id);
      try {
        await saveVersioned(this.#taskFile, REMOTE_TASKS_FILE.version, kept);
      } catch (error) {
        this.logger.warn({ error }, "could not save the remote tasks file");
      }
    });
  }
}

function stateOf(item: TargetTask): RemoteTaskRecord["state"] {
  return item.record.state;
}

function isTerminal(state: RemoteTaskRecord["state"]) {
  // A disconnected outgoing task can be reconciled from its worker after reconnect.
  return ["completed", "failed", "cancelled", "denied"].includes(state);
}
