import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type { AgentCommand } from "./agentlink.js";

/**
 * A stdio MCP server the orchestrator gets while the Network tab is on: it
 * lets an orchestrator on this machine list paired machines' agents and local
 * models, send them tasks and wait for the results. Every call goes to this
 * machine's own daemon on 127.0.0.1, which signs and checks the remote side.
 */

export const NETWORK_SERVER = "baton_network";
const TOOL_NAMES = ["network_workers", "network_route_task", "network_wait", "network_cancel"];
export const NETWORK_TOOLS = TOOL_NAMES.map((name) => `mcp__${NETWORK_SERVER}__${name}`);

let endpoint: { port: () => number; enabled: () => boolean } | undefined;

/** Called by the daemon once it listens; the orchestrator launch reads it. */
export function setNetworkEndpoint(next: typeof endpoint) {
  endpoint = next;
}

/** The MCP server command for an orchestrator, or undefined while the Network tab is off. */
export function networkServer(): AgentCommand | undefined {
  if (!endpoint?.enabled()) return undefined;
  return {
    command: process.execPath,
    args: [fileURLToPath(import.meta.url), String(endpoint.port())],
    env: {},
  };
}

const TERMINAL = new Set(["completed", "failed", "cancelled", "denied", "disconnected"]);
const Model = z.object({ id: z.string(), label: z.string(), backend: z.string() });
const Status = z.object({
  enabled: z.boolean(),
  workspace: z.object({ id: z.string().optional(), ready: z.boolean() }).optional(),
  peers: z
    .object({
      peers: z.array(z.object({ identity: z.object({ machineId: z.string(), name: z.string() }) })),
    })
    .optional(),
  tasks: z
    .array(
      z.object({
        id: z.string(),
        direction: z.string(),
        state: z.string(),
        peerName: z.string(),
        modelId: z.string(),
        error: z.string().optional(),
        integration: z.string().optional(),
        result: z.string().optional(),
      }),
    )
    .optional(),
});

const RouteArgs = z.object({
  machine_id: z.string().min(1),
  model_id: z.string().min(1),
  working_directory: z.string().min(1),
  prompt: z.string().min(1),
  files: z.array(z.string()).default([]),
  reads: z.array(z.string()).default([]),
  intents: z.array(z.string()).default([]),
});
const WaitArgs = z.object({
  ids: z.array(z.string()).min(1),
  timeout_seconds: z.number().int().min(5).max(600).default(300),
});
const CancelArgs = z.object({ id: z.string().min(1) });

export const TOOL_LIST = [
  {
    name: "network_workers",
    description:
      "List paired machines on the Baton network and the agents and local models each can run. Tiers: CLI agents are strong except Haiku; `remote:local` is that machine's local model (weak unless its owner says otherwise).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "network_route_task",
    description:
      "Send one well-defined task to an agent or local model on a paired machine. working_directory is the repository folder relative to the admin workspace (e.g. `my-app`). The worker pulls it from the admin, works in its own copy, and the admin gets the changes on branch baton/remote-<task>.",
    inputSchema: {
      type: "object",
      required: ["machine_id", "model_id", "working_directory", "prompt"],
      properties: {
        machine_id: { type: "string" },
        model_id: { type: "string", description: "An id from network_workers, e.g. remote:codex" },
        working_directory: { type: "string" },
        prompt: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        reads: { type: "array", items: { type: "string" } },
        intents: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "network_wait",
    description:
      "Wait until the given network task IDs finish (or the timeout passes) and return each one's state, result and branch. Call again while any are still running.",
    inputSchema: {
      type: "object",
      required: ["ids"],
      properties: {
        ids: { type: "array", items: { type: "string" } },
        timeout_seconds: { type: "integer", minimum: 5, maximum: 600 },
      },
    },
  },
  {
    name: "network_cancel",
    description: "Cancel a network task that is stuck or going the wrong way.",
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
  },
];

type Fetch = typeof fetch;

export function networkTools(port: number, fetcher: Fetch = fetch) {
  const base = `http://127.0.0.1:${port}`;
  async function call(path: string, body?: unknown): Promise<unknown> {
    const response = await fetcher(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const value: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = z.object({ error: z.string() }).safeParse(value);
      throw new Error(error.success ? error.data.error : `Baton returned ${response.status}.`);
    }
    return value;
  }
  const status = async () => {
    const parsed = Status.parse(await call("/local/remote"));
    if (!parsed.enabled) throw new Error("The Baton network is off on this machine.");
    return parsed;
  };
  return {
    async network_workers() {
      const current = await status();
      const machines = await Promise.all(
        (current.peers?.peers ?? []).map(async (peer) => {
          try {
            const caps = z.object({ models: z.array(Model).default([]) }).parse(
              await call("/local/remote/capabilities", {
                peerMachineId: peer.identity.machineId,
              }),
            );
            return {
              machine_id: peer.identity.machineId,
              name: peer.identity.name,
              online: true,
              models: caps.models.map((model) => ({
                ...model,
                tier: model.backend === "local" ? "weak" : "strong",
              })),
            };
          } catch (error) {
            return {
              machine_id: peer.identity.machineId,
              name: peer.identity.name,
              online: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );
      return { workspace_ready: current.workspace?.ready ?? false, machines };
    },
    async network_route_task(args: unknown) {
      const input = RouteArgs.parse(args);
      const current = await status();
      if (!current.workspace?.id)
        throw new Error("Choose a workspace in Baton's Network tab first.");
      const result = z.object({ task: z.object({ id: z.string() }) }).parse(
        await call("/local/remote/tasks", {
          peerMachineId: input.machine_id,
          modelId: input.model_id,
          workspaceId: current.workspace.id,
          workingDirectory: input.working_directory,
          prompt: input.prompt,
          files: input.files,
          reads: input.reads,
          intents: input.intents,
          requesterAgent: "Baton orchestrator",
        }),
      );
      return { task_id: result.task.id };
    },
    async network_wait(
      args: unknown,
      sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
    ) {
      const input = WaitArgs.parse(args);
      const until = Date.now() + input.timeout_seconds * 1000;
      for (;;) {
        const tasks = (await status()).tasks ?? [];
        const picked = input.ids.map(
          (id) => tasks.find((task) => task.id === id) ?? { id, state: "unknown" },
        );
        const done = picked.every((task) => TERMINAL.has(task.state) || task.state === "unknown");
        if (done || Date.now() >= until)
          return {
            all_finished: done,
            tasks: picked.map((task) => ({
              ...task,
              ...("result" in task && task.result ? { result: task.result.slice(-4000) } : {}),
            })),
          };
        await sleep(3000);
      }
    },
    async network_cancel(args: unknown) {
      const input = CancelArgs.parse(args);
      await call(`/local/remote/tasks/${encodeURIComponent(input.id)}/cancel`, {});
      return { cancelled: input.id };
    },
  };
}

const Request = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** Handles one JSON-RPC message; undefined for notifications. */
export async function handleMessage(
  tools: ReturnType<typeof networkTools>,
  raw: unknown,
): Promise<object | undefined> {
  const parsed = Request.safeParse(raw);
  if (!parsed.success) return undefined;
  const { id, method, params } = parsed.data;
  if (id === undefined) return undefined;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion:
          typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: NETWORK_SERVER, version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOL_LIST });
    case "tools/call": {
      const name = typeof params?.name === "string" ? params.name : "";
      const args = params?.arguments ?? {};
      try {
        if (!TOOL_NAMES.includes(name)) throw new Error(`Unknown tool ${name}.`);
        const result = await tools[name as keyof typeof tools](args);
        return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (error) {
        return reply({
          isError: true,
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        });
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } };
  }
}

function main() {
  const port = z.coerce.number().int().min(1).max(65535).parse(process.argv[2]);
  const tools = networkTools(port);
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    void handleMessage(tools, message).then((response) => {
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
