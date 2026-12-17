import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { BatonEvent } from "@baton/core";
import { z } from "zod";
import { type AgentCommand, agentlinkHome, readService } from "./agentlink.js";
import { isDirectLoopback } from "./auth.js";
import type { Run } from "./conversation-store.js";
import type { BatonApp } from "./handoff-routes.js";
import type { LocalSessions } from "./local-sessions.js";
import {
  isDirectory,
  KEEGAN_SERVER,
  KEEGAN_TOOLS,
  type Reference,
  ReferenceVault,
  vaultInstructions,
} from "./vault.js";

const Turn = z.object({
  message: z.string().trim().min(1).max(32000),
  session: z.uuid().optional(),
  model: z.enum(["sonnet", "opus"]).default("sonnet"),
  effort: z.enum(["low", "medium", "high"]).default("medium"),
});

/**
 * How to launch Santaro's MCP server: SANTARO_BINARY (and SANTARO_CONFIG) when
 * set, else the command Santaro registered in the agentlink registry.
 */
export function santaroServer(
  env: NodeJS.ProcessEnv = process.env,
  home = agentlinkHome(),
): AgentCommand | undefined {
  if (env.SANTARO_BINARY) {
    if (!existsSync(env.SANTARO_BINARY)) return undefined;
    return {
      command: env.SANTARO_BINARY,
      args: [],
      env: env.SANTARO_CONFIG ? { SANTARO_CONFIG: env.SANTARO_CONFIG } : {},
    };
  }
  const registered = readService("santaro", home)?.mcp;
  return registered && existsSync(registered.command) ? registered : undefined;
}

export function registerDelegation(app: BatonApp, catalog: LocalSessions) {
  const store = catalog.conversations;
  const controller = new AbortController();
  const active = new Set<Promise<void>>();
  app.addHook("onClose", async () => {
    controller.abort();
    await Promise.allSettled(active);
  });
  const vault = new ReferenceVault(
    store.directory ? `${store.directory.replace(/\.conversations$/, "")}.vault.json` : undefined,
  );

  function record(run: Run, kind: BatonEvent["kind"], text: string) {
    const event: BatonEvent = {
      id: randomUUID(),
      sessionId: `santaro-orchestrator:${run.id}`,
      agent: "claude-code",
      projectPath: run.cwd,
      seq: Date.now(),
      ts: new Date().toISOString(),
      kind,
      text,
      meta: {
        santaro: { role: "orchestrator", title: run.title },
        santaroKind: "task",
        model: run.model,
        status: run.state,
      },
    };
    store.record(run, event);
    catalog.observe([event]);
  }

  async function execute(run: Run, message: string) {
    const reference = await vault.current();
    const tools = [
      "route_task",
      "wait_for_tasks",
      "get_task_status",
      "cancel_task",
      "get_usage_report",
      "run_local",
      "list_claims",
      "integrate_task",
    ].map((name) => `mcp__santaro__${name}`);
    if (reference.graph) tools.push(...KEEGAN_TOOLS);
    const instructions = orchestratorInstructions(run, reference);
    const router = santaroServer();
    if (!router) throw new Error("Santaro is not installed or has not registered yet.");
    const mcp = {
      mcpServers: {
        santaro: { command: router.command, args: router.args, env: router.env },
        ...(reference.graph ? { [KEEGAN_SERVER]: reference.graph } : {}),
      },
    };
    const args = [
      "-p",
      "--output-format",
      "json",
      "--model",
      run.model,
      "--effort",
      run.effort,
      run.resumed ? "--resume" : "--session-id",
      run.id,
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify(mcp),
      "--tools",
      "",
      "--allowedTools",
      tools.join(","),
      "--append-system-prompt",
      instructions,
    ];
    try {
      const output = await new Promise<string>((accept, reject) => {
        const child = spawn(process.env.BATON_CLAUDE_BINARY ?? "claude", args, {
          cwd: run.cwd,
          windowsHide: true,
          signal: controller.signal,
          // wait_for_tasks blocks for up to nine minutes by design.
          env: { ...process.env, MCP_TOOL_TIMEOUT: "660000" },
        });
        let stdout = "",
          stderr = "";
        child.once("error", reject);
        child.stdin.on("error", () => {});
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.length > 4_000_000) {
            child.kill();
            reject(new Error("Orchestrator response too large."));
          }
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-4000);
        });
        child.once("close", (code) =>
          code === 0
            ? accept(stdout)
            : reject(new Error(stderr || stdout.slice(-1500) || `Claude exited with code ${code}`)),
        );
        child.stdin.end(message);
      });
      const reply = z
        .object({ result: z.string().min(1), is_error: z.boolean().optional() })
        .parse(JSON.parse(output));
      if (reply.is_error) throw new Error(reply.result);
      run.resumed = true;
      run.state = /^\s*\[INPUT\]/i.test(reply.result) ? "waiting" : "ready";
      record(run, "reply", reply.result.replace(/^\s*\[INPUT\]\s*/i, ""));
    } catch (error) {
      run.state = "failed";
      record(run, "system", error instanceof Error ? error.message : "Could not run Claude.");
    }
  }

  app.get("/local/vault", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const reference = await vault.current();
    return reply.header("cache-control", "no-store").send({
      version: 1,
      connected: reference.vault !== undefined,
      ...(reference.vault ? { vault: reference.vault } : {}),
      source: reference.source,
      graph: reference.graph !== undefined,
      projects: reference.projects.length,
    });
  });
  app.post("/local/vault", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const body = z.object({ path: z.string().min(1).max(1024) }).safeParse(req.body);
    if (!body.success || !isDirectory(body.data.path))
      return reply.code(400).send({ error: "Choose an existing folder." });
    await vault.choose(body.data.path);
    return reply.code(204).send();
  });
  app.get("/local/delegation", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    return reply.header("cache-control", "no-store").send({ version: 1, runs: store.list() });
  });
  app.post("/local/delegation", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const body = Turn.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "Invalid delegation message or settings." });
    if (!santaroServer())
      return reply.code(503).send({
        error:
          "Santaro router is missing. Install Santaro and start it once so it registers, or set SANTARO_BINARY.",
      });
    const { session, message, model, effort } = body.data;
    const run: Run | undefined = session
      ? store.records.get(session)?.run
      : {
          id: randomUUID(),
          cwd: process.cwd(),
          title: message.slice(0, 80),
          model,
          effort,
          state: "ready",
          resumed: false,
        };
    if (!run) return reply.code(404).send({ error: "This conversation is no longer active." });
    if (run.state === "running")
      return reply.code(409).send({ error: "The orchestrator is still working." });
    const next: Run = { ...run, state: "running" };
    record(next, "prompt", message);
    const job = execute(next, message).catch((error) => {
      app.log.error({ err: error }, "Could not save the orchestrator response");
    });
    active.add(job);
    void job.finally(() => active.delete(job));
    return reply.code(202).send({ id: run.id });
  });
}

/** The orchestrator's standing orders: autonomous, cheap to run, and safe with parallel work. */
export function orchestratorInstructions(
  run: Pick<Run, "id" | "cwd">,
  reference: Reference,
): string {
  return [
    "Act as the user's Santaro orchestrator and work autonomously until the request is done.",
    `Use ${run.cwd} as the default working_dir. Set baton.orchestrator_id to ${run.id} on every route_task and run_local, and give each a short baton.title.`,
    "Parallel work: start independent tasks with async_mode=true. In `files`, list the paths each task will edit, in `reads` the paths it relies on, and in `intents` paths it may touch later. Santaro leases these claims: disjoint tasks share the folder, and overlapping writers in a git repository run at the same time in isolated worktrees that merge back when they finish (outside git they run one after another). Check list_claims to split work so it rarely overlaps. Set read_only for research or review. Put an earlier task's ID in baton.depends_on when a task builds on it.",
    "Conflicts: a task whose isolated changes no longer apply ends with status `conflict` and keeps its patch. Settle it with integrate_task: retry once the other work is in, three_way to merge with conflict markers and then route a task to resolve them, or discard and re-route.",
    'Delegation layers: workers can delegate too, up to three layers. A layer-1 CLI can hand pieces to a different CLI, which can hand pieces to the local Qwen3.6 model (preferred_model="opencode"), which works alone. Route small, well-specified edits straight to opencode to save quota.',
    "Waiting: call wait_for_tasks with the IDs you started and call it again until every task has finished. Never stop to ask whether to keep waiting. Your Santaro server stops when your reply ends, killing unfinished tasks, so never end a reply while tasks you started are running unless you cancel them first.",
    "Monitoring: wait_for_tasks returns early on new errors or a stall, with a local model's progress note. Cancel a task with cancel_task when it is stuck or going the wrong way, then re-route the remaining work.",
    "Quota: when route_task returns confirmation_required and offers spillover backends, re-route at once with preferred_model set to the first spillover. Ask the user only before force_override=true.",
    "Verification: after code changes, run the project's checks with run_local (for this repo, `pnpm check`), passing the finished task IDs in baton.depends_on. If checks fail, route a fix and verify again.",
    "Reading results: digests carry each worker's trimmed final answer. Use get_task_status with verbose=true only when a digest is not enough.",
    vaultInstructions(reference),
    "Stop and begin your final reply with [INPUT] followed by one question only when you need a decision only the user can make. Otherwise finish the work and report what changed, what was verified, and anything left.",
  ]
    .filter(Boolean)
    .join("\n");
}
