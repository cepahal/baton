import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { BatonEvent } from "@baton/core";
import {
  type AgentChoiceData,
  AgentSelectionUpdate,
  DEFAULT_DELEGATION_ORDER,
  type DelegationOrder,
  delegationWorkers,
} from "@baton/core";
import { z } from "zod";
import { agentCommand, availableAgentChoices } from "./agent-catalog.js";
import { type AgentCommand, agentlinkHome, readService } from "./agentlink.js";
import { isDirectLoopback } from "./auth.js";
import type { Run } from "./conversation-store.js";
import { registerDelegationOrder } from "./delegation-order-store.js";
import type { BatonApp } from "./handoff-routes.js";
import type { LocalSessions } from "./local-sessions.js";
import { NETWORK_SERVER, NETWORK_TOOLS, networkServer } from "./network-mcp.js";
import {
  buildLaunchPlan,
  finalReply,
  externalSessionId as readExternalSessionId,
} from "./orchestrator-runner.js";
import {
  isDirectory,
  KEEGAN_SERVER,
  KEEGAN_TOOLS,
  type Reference,
  ReferenceVault,
  vaultInstructions,
} from "./vault.js";
import { currentVersionWarning } from "./version-check.js";

const Project = z.object({
  directory: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine((p) => isAbsolute(p) && isDirectory(p)),
  files: z.string().max(4096).optional(),
  reads: z.string().max(4096).optional(),
  test: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.py$/)
    .optional(),
});
const Turn = z.object({
  project: Project.optional(),
  orchestratorOnly: z.boolean().optional(),
  message: z.string().trim().min(1).max(32000),
  session: z.uuid().optional(),
  agent: z
    .enum(["claude-code", "codex", "cursor", "amp", "opencode", "antigravity"])
    .default("claude-code"),
  model: z.string().max(256).default("sonnet"),
  effort: z.string().max(32).default("medium"),
  selectedAgents: z.array(z.string().max(256)).max(64).optional(),
});

export type SpawnSpec = {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
};

/** cmd.exe stops reading a command at a line break and cannot represent NUL. */
const CMD_UNREPRESENTABLE = /[\r\n\0]/;
/** cmd.exe truncates command lines at 8191 characters; leave room for `cmd.exe /d /s /c`. */
const CMD_LINE_LIMIT = 8000;

/**
 * One argument as `cmd.exe /d /s /c` hands it, unchanged, to a `.cmd` shim's `%*`. The argument
 * is wrapped for the C runtime's parser (backslashes before quotes), then every cmd metacharacter,
 * quotes included, is caret-escaped so cmd never enters quote mode and the carets are consumed.
 * `%` is different: cmd expands `%NAME%` and `%NAME:a=b%` (it reads the name before the colon)
 * before it looks at carets, so `^%` does not stop `%PATH:;=&%`. A caret directly after the `%`
 * makes the name start with `^`, which can never be defined, so the text is left alone.
 */
function escapeCmdToken(value: string): string {
  const quoted = `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  const meta = /[()!^"<>&|]/g;
  // Escaped twice: cmd.exe consumes one layer, and the shim re-parses `%*` and consumes the other.
  return quoted
    .replace(meta, "^$&")
    .replace(meta, "^$&")
    .replace(/%(?!\^)/g, "%^");
}

/**
 * Resolves a CLI path and argv into a `spawn()`-safe specification.
 * On Windows, libuv cannot execute `.cmd`, `.bat`, or `.ps1` shims directly,
 * so `.cmd`/`.bat` go through `cmd.exe /d /s /c` with escaping and `.ps1`
 * goes through `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`.
 */
export function resolveSpawnSpec(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SpawnSpec {
  if (platform !== "win32") {
    return { command, args: [...args], windowsVerbatimArguments: false };
  }
  const ext = extname(command).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    // Inside quotes cmd still expands %VAR%, and a caret would be literal, so such a path can't be quoted safely.
    if (/[%"\r\n\0]/.test(command))
      throw new Error(
        `Cannot run ${command} through cmd.exe: its path has a %, a quote or a line break.`,
      );
    const unrepresentable = args.findIndex((arg) => CMD_UNREPRESENTABLE.test(arg));
    if (unrepresentable >= 0)
      throw new Error(
        `Cannot pass argument ${unrepresentable + 1} to ${command}: a Windows .cmd shim cannot receive line breaks in arguments. Send the text on stdin or in a file instead.`,
      );
    const commandLine = [`"${command}"`, ...args.map(escapeCmdToken)].join(" ");
    if (commandLine.length > CMD_LINE_LIMIT)
      throw new Error(
        `Cannot run ${command}: its arguments are longer than cmd.exe allows (${CMD_LINE_LIMIT} characters). Send the text on stdin or in a file instead.`,
      );
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  if (ext === ".ps1") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", command, ...args],
      windowsVerbatimArguments: false,
    };
  }
  return { command, args: [...args], windowsVerbatimArguments: false };
}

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
  const delegationOrder = registerDelegationOrder(
    app,
    store.directory ? join(dirname(store.directory), "delegation-order.json") : undefined,
    () => catalog.agentPreferences.catalog().selected,
  );
  const controller = new AbortController();
  const active = new Set<Promise<void>>();
  app.addHook("onClose", async () => {
    controller.abort();
    await Promise.allSettled(active);
  });
  const vault = new ReferenceVault(
    store.directory ? `${store.directory.replace(/\.conversations$/, "")}.vault.json` : undefined,
  );

  function record(run: Run, kind: BatonEvent["kind"], text: string, child = kind === "reply") {
    const agent: BatonEvent["agent"] =
      run.agent === "codex"
        ? "codex"
        : run.agent === "cursor"
          ? "cursor"
          : run.agent === "antigravity"
            ? "agy"
            : run.agent === "opencode" || run.agent === "amp"
              ? "local"
              : "claude-code";
    const event: BatonEvent = {
      id: randomUUID(),
      sessionId:
        run.promptSession && !child ? `santaro-prompt:${run.id}` : `santaro-orchestrator:${run.id}`,
      agent,
      projectPath: run.cwd,
      seq: Date.now(),
      ts: new Date().toISOString(),
      kind,
      text,
      meta: {
        santaro: run.promptSession
          ? child
            ? {
                role: "orchestrator",
                title: run.title,
                parentSessionId: `santaro-prompt:${run.id}`,
              }
            : { role: "prompt", title: run.title }
          : { role: "orchestrator", title: run.title },
        santaroKind: "task",
        model: run.model,
        status: run.state,
      },
    };
    store.record(run, event);
    catalog.observe([event]);
  }

  // A project turn is controlled by Baton. Each worker gets one pinned
  // Santaro request. No model decides whether another provider may see it.
  async function projectTurn(run: Run, message: string, project: z.infer<typeof Project>) {
    const prompt = join(tmpdir(), "baton-task-" + randomUUID() + ".txt");
    try {
      const server = santaroServer();
      if (!server) throw new Error("Santaro is unavailable.");
      const binary = /^santaro(\.exe)?$/i.test(basename(server.command))
        ? join(dirname(server.command), "santaro-router" + extname(server.command))
        : server.command;
      if (!existsSync(binary)) throw new Error("Santaro router missing: " + binary);
      const catalog = catalogForTurn();
      const order = [...delegationOrder()];
      const errors: string[] = [];
      writeFileSync(prompt, message, { mode: 0o600, flag: "wx" });
      for (const id of order) {
        if (controller.signal.aborted) throw new Error("Baton stopped.");
        const choice = catalog.available.find(
          (c) => c.id === id && c.available && catalog.selected.includes(id),
        );
        const local =
          id === "ollama:qwen3.5:4b"
            ? "qwen3.5:4b"
            : choice?.local && choice.model?.startsWith("ollama/")
              ? choice.model.slice(7)
              : undefined;
        const backend = local
          ? "ollama"
          : choice?.backend === "claude-code"
            ? "claude"
            : choice?.backend === "antigravity"
              ? "agy"
              : choice?.backend === "codex"
                ? "codex"
                : undefined;
        if (!backend) {
          errors.push(id + " is unavailable or unsupported");
          continue;
        }
        const args = [
          "delegate",
          "--dir",
          project.directory,
          "--prompt-file",
          prompt,
          "--model",
          backend,
          "--standalone",
          "--no-failover",
        ];
        const model = local ?? choice?.model;
        if (model) args.push("--model-name", model);
        if (project.files) args.push("--files", project.files);
        const reads = [project.reads, project.test].filter(Boolean).join(",");
        if (reads) args.push("--reads", reads);
        if (project.test) args.push("--verify", "python " + project.test);
        record(run, "system", "Running " + id);
        let raw: string;
        try {
          const response = await promisify(execFile)(binary, args, {
            cwd: project.directory,
            windowsHide: true,
            signal: controller.signal,
            env: { ...process.env, ...server.env },
            encoding: "utf8",
            maxBuffer: 4000000,
          });
          raw = response.stdout;
        } catch (error) {
          const failure = error as { stdout?: string; stderr?: string; message: string };
          if (!failure.stdout) throw new Error(failure.stderr?.slice(-800) || failure.message);
          const failed = JSON.parse(failure.stdout);
          const reason = id + " — " + (failed.reason ?? failed.status);
          if (!["failed", "timed_out", "incomplete", "unavailable"].includes(failed.status))
            throw new Error(reason);
          errors.push(reason);
          record(run, "system", reason);
          continue;
        }
        const result = JSON.parse(raw);
        if (result.status !== "completed" || result.latest?.model !== backend)
          throw new Error("Unexpected worker result from " + id);
        run.state = "ready";
        record(run, "reply", id + " — " + (result.latest.answer || "Completed"));
        return;
      }
      throw new Error(errors.join("\n") || "No eligible project workers.");
    } catch (error) {
      run.state = "failed";
      record(run, "system", error instanceof Error ? error.message : "Project task failed.");
    } finally {
      if (existsSync(prompt)) unlinkSync(prompt);
    }
  }

  function catalogForTurn() {
    return catalog.agentPreferences.catalog(availableAgentChoices());
  }

  async function execute(run: Run, message: string) {
    const reference = await vault.current();
    const router = run.orchestratorOnly ? undefined : santaroServer();
    if (!run.orchestratorOnly && !router)
      throw new Error("Santaro is not installed or has not registered yet.");
    const available = availableAgentChoices();
    const choice = available.find(
      (candidate) =>
        candidate.available &&
        candidate.backend === run.agent &&
        (candidate.model ?? "default") === run.model,
    );
    if (!choice?.canOrchestrate) throw new Error("The selected orchestrator is not installed.");
    const selectedIds = new Set(run.selectedAgents);
    const currentSelection = new Set(catalog.agentPreferences.catalog(available).selected);
    const selectedChoices = available.filter(
      (candidate) =>
        candidate.available && selectedIds.has(candidate.id) && currentSelection.has(candidate.id),
    );
    const instructions = run.orchestratorOnly
      ? "Handle this request yourself. Do not delegate, start workers, or use Santaro. If you cannot perform an action, explain the limitation."
      : orchestratorInstructions(run, reference, {
          orchestrator: choice,
          availableAgents: selectedChoices,
          order: delegationOrder(),
          network: networkServer() !== undefined,
        }) +
        (run.project
          ? `\nProject: ${run.project.directory}. ${run.project.files ? `Edit only: ${run.project.files}.` : ""} ${run.project.reads ? `Read-only paths: ${run.project.reads}.` : ""} ${run.project.test ? `Run python ${run.project.test} to verify.` : ""}`
          : "");
    const fileBase = join(tmpdir(), `baton-${run.id}-${randomUUID()}`);
    const plan = buildLaunchPlan({
      run,
      choice,
      router,
      instructions,
      message: conversationPrompt(run, message, store.records.get(run.id)?.events ?? []),
      command: agentCommand(run.agent),
      files: {
        result: `${fileBase}.txt`,
        config: `${fileBase}.json`,
        prompt: `${fileBase}.md`,
      },
      ...extraServers(reference),
      ...versionField(),
    });
    const temporaryFiles = [
      ...plan.files.map((file) => file.path),
      ...(plan.resultFile ? [plan.resultFile] : []),
    ];
    try {
      for (const file of plan.files) writeFileSync(file.path, file.contents, { mode: 0o600 });
      const output = await new Promise<string>((accept, reject) => {
        const spawnSpec = resolveSpawnSpec(plan.command, plan.args, process.platform, plan.env);
        const child = spawn(spawnSpec.command, spawnSpec.args, {
          cwd: run.cwd,
          windowsHide: true,
          windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
          signal: controller.signal,
          env: plan.env,
        });
        let stdout = "",
          stderr = "";
        child.once("error", reject);
        child.stdin.on("error", () => {});
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.length > 4_000_000) {
            child.kill();
            reject(new Error("The orchestrator response was too large."));
          }
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-4000);
        });
        child.once("close", (code) =>
          code === 0
            ? accept(stdout)
            : reject(
                new Error(
                  stderr || stdout.slice(-1500) || `${choice.label} exited with code ${code}`,
                ),
              ),
        );
        child.stdin.end(plan.input);
      });
      const outputFile =
        plan.resultFile && existsSync(plan.resultFile)
          ? readFileSync(plan.resultFile, "utf8")
          : undefined;
      const parsed = finalReply(run.agent, output, outputFile);
      if (parsed.error) throw new Error(parsed.error);
      const reply = parsed.reply.trim();
      if (!reply) throw new Error("The orchestrator returned an empty response.");
      run.externalSessionId = readExternalSessionId(run.agent, output) ?? run.externalSessionId;
      run.resumed = true;
      run.state = /^\s*\[INPUT\]/i.test(reply) ? "waiting" : "ready";
      record(run, "reply", reply.replace(/^\s*\[INPUT\]\s*/i, ""));
    } catch (error) {
      run.state = "failed";
      record(
        run,
        "system",
        error instanceof Error ? error.message : `Could not run ${choice.label}.`,
      );
    } finally {
      for (const file of temporaryFiles) {
        try {
          unlinkSync(file);
        } catch {
          // The agent may fail before creating its output file.
        }
      }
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
  app.get("/local/agents", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    return reply.header("cache-control", "no-store").send(catalog.agentPreferences.catalog());
  });
  app.put("/local/agents", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const input = AgentSelectionUpdate.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid agent selection." });
    try {
      return reply.send(catalog.agentPreferences.update(input.data));
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : "Invalid agent selection.",
      });
    }
  });
  app.post("/local/delegation", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const body = Turn.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "Invalid delegation message or settings." });
    const { session, message, agent, model, effort, selectedAgents, project } = body.data;
    const available = availableAgentChoices();
    const configured = catalog.agentPreferences.catalog(available);
    const selected = selectedAgents ?? configured.selected;
    if (selected.some((id) => !configured.selected.includes(id))) {
      return reply.code(400).send({ error: "Choose agents from the saved selection." });
    }
    let run: Run | undefined;
    if (session) {
      run = store.records.get(session)?.run;
      if (!run) return reply.code(404).send({ error: "This conversation is no longer active." });
    } else if (project) {
      const first = delegationOrder()[0];
      const choice = available.find((candidate) => candidate.id === first && candidate.available);
      if (!choice?.canOrchestrate || !selected.includes(choice.id))
        return reply
          .code(400)
          .send({ error: "Choose an available first model in Settings → Delegation order." });
      run = {
        id: randomUUID(),
        cwd: project.directory,
        title: message.slice(0, 80),
        agent: choice.backend,
        model: choice.model ?? "default",
        effort: choice.efforts.includes(effort) ? effort : (choice.efforts[0] ?? "default"),
        selectedAgents: selected,
        state: "ready",
        resumed: false,
        promptSession: true,
        project,
      };
    } else {
      const choice = available.find(
        (candidate) => candidate.backend === agent && (candidate.model ?? "default") === model,
      );
      if (
        !choice?.canOrchestrate ||
        !selected.includes(choice.id) ||
        !choice.efforts.includes(effort)
      ) {
        return reply
          .code(400)
          .send({ error: "Choose an installed orchestrator and supported effort." });
      }
      run = {
        id: randomUUID(),
        cwd: process.cwd(),
        orchestratorOnly: body.data.orchestratorOnly,
        title: message.slice(0, 80),
        agent,
        model,
        effort,
        selectedAgents: selected,
        state: "ready",
        resumed: false,
        promptSession: true,
      };
    }
    if (!run.orchestratorOnly && !santaroServer())
      return reply.code(503).send({
        error:
          "Santaro router is missing. Install Santaro and start it once so it registers, or set SANTARO_BINARY.",
      });
    if (run.project && !Project.safeParse(run.project).success)
      return reply.code(400).send({ error: "Project directory is no longer available." });
    if (run.state === "running")
      return reply.code(409).send({ error: "The orchestrator is still working." });
    const next: Run = { ...run, state: "running" };
    record(next, "prompt", message);
    if (next.promptSession) {
      record(next, "system", `Running ${next.model}`);
      record(next, "system", `Starting ${next.model} session`, true);
    }
    const job = (
      next.project && next.model === "Santaro"
        ? projectTurn(next, message, Project.parse(next.project))
        : execute(next, message)
    ).catch((error) => {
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
  agents: {
    orchestrator?: AgentChoiceData;
    availableAgents?: AgentChoiceData[];
    order?: DelegationOrder;
    /** Whether the Baton network tools are attached (Network tab on). */
    network?: boolean;
  } = {},
): string {
  const available = agents.availableAgents ?? [];
  const ordered = delegationWorkers(
    agents.order ?? DEFAULT_DELEGATION_ORDER,
    available,
    agents.orchestrator?.id,
  );
  const agentRoster = ordered.slice(0, 1).map((choice) => {
    const preferredModel = {
      "claude-code": "claude",
      codex: "codex",
      cursor: "cursor",
      amp: "amp",
      opencode: "opencode",
      antigravity: "agy",
    }[choice.backend];
    const native = choice.local && choice.model?.startsWith("ollama/");
    const model = native ? choice.model?.slice(7) : choice.model;
    return `- ${choice.label} (preferred_model="${native ? "ollama" : preferredModel}"${model ? `, model_name="${model}"` : ""}; effort: ${choice.efforts.join(", ")})${choice.local ? " [local]" : ""} [${agentTier(choice)}]`;
  });
  const roster = [
    `Current orchestrator: ${agents.orchestrator?.label ?? "the host chat agent"}.`,
    "Only the following agent is in your immediately following delegation layer:",
    ...(agentRoster.length ? agentRoster : ["- No delegated coding agents are selected."]),
    "Use the next-layer agent for suitable bounded tasks. Include its identity and the remaining layer order in each task prompt. Do not route to an agent outside the immediate next layer.",
  ].join("\n");
  const nextWorkerTarget = ordered[1];
  const nestedRoute = nextWorkerTarget?.local
    ? nextWorkerTarget.model?.startsWith("ollama/")
      ? `--model ollama --model-name ${nextWorkerTarget.model.slice(7)}`
      : `--model opencode --model-name ${nextWorkerTarget.model ?? ""}`
    : undefined;
  return [
    "Act as the user's Santaro orchestrator and work autonomously until the request is done.",
    roster,
    `Use ${run.cwd} as the default working_dir. Set baton.orchestrator_id to ${run.id} on every route_task and run_local, and give each a short baton.title.`,
    "Parallel work: start independent tasks with async_mode=true. In `files`, list the paths each task will edit, in `reads` the paths it relies on, and in `intents` paths it may touch later. Santaro leases these claims: disjoint tasks share the folder, and overlapping writers in a git repository run at the same time in isolated worktrees that merge back when they finish (outside git they run one after another). Check list_claims to split work so it rarely overlaps. Set read_only for research or review. Put an earlier task's ID in baton.depends_on when a task builds on it.",
    "Conflicts: a task whose isolated changes no longer apply ends with status `conflict` and keeps its patch. Settle it with integrate_task: retry once the other work is in, three_way to merge with conflict markers and then route a task to resolve them, or discard and re-route.",
    `Delegation layers: ${[agents.orchestrator?.label ?? "Orchestrator", ...ordered.map((choice) => choice.label)].join(" -> ")}. Each session may delegate only to agents in the immediately following configured layer, never to itself or another layer. Pass this rule, the remaining layer order, and the selected roster into each routed task. A worker at the last layer works alone. If the next layer is unavailable, report that and continue the work yourself.`,
    ...(nestedRoute
      ? [
          `When routing to ${ordered[0]?.label ?? "the next worker"}, include this exact instruction in its task prompt: Your only delegation target is ${nextWorkerTarget?.label}; use Santaro delegate with ${nestedRoute} for every child task. Do not use Santaro's default local model.`,
        ]
      : []),
    `For a task with independent parts, such as several UI fixes, split it and delegate at least one bounded part to the next layer when available. A session can start as many next-layer tasks as useful, but run no more than ${MAX_LARGE_LOCAL} local-model tasks at once. Wait for delegated work and integrate the results before finishing.`,
    "Waiting: call wait_for_tasks with the IDs you started and call it again until every task has finished. Never stop to ask whether to keep waiting. Your Santaro server stops when your reply ends, killing unfinished tasks, so never end a reply while tasks you started are running unless you cancel them first.",
    "Monitoring: wait_for_tasks returns early on new errors or a stall, with a local model's progress note. Cancel a task with cancel_task when it is stuck or going the wrong way, then re-route the remaining work.",
    "Quota: if the next-layer agent is unavailable or at quota, do that bounded task yourself. Ask the user only before force_override=true.",
    "Verification: after code changes, run the project's checks with run_local (for this repo, `pnpm check`), passing the finished task IDs in baton.depends_on. If checks fail, route a fix and verify again.",
    "Reading results: digests carry each worker's trimmed final answer. Use get_task_status with verbose=true only when a digest is not enough.",
    vaultInstructions(reference),
    "Stop and begin your final reply with [INPUT] followed by one question only when you need a decision only the user can make. Otherwise finish the work and report what changed, what was verified, and anything left.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Santaro is always attached; Keegan when a graph exists; the network when the tab is on. */
function extraServers(reference: Reference) {
  const servers: Record<string, AgentCommand> = {};
  const tools: string[] = [];
  if (reference.graph) {
    servers[KEEGAN_SERVER] = reference.graph;
    tools.push(...KEEGAN_TOOLS);
  }
  const network = networkServer();
  if (network) {
    servers[NETWORK_SERVER] = network;
    tools.push(...NETWORK_TOOLS);
  }
  return tools.length ? { extraServers: servers, extraAllowedTools: tools } : {};
}

/** How many tasks on the strong local model may run at once (Santaro caps OpenCode too). */
export const MAX_LARGE_LOCAL = 2;
/** Local models at least this many billion parameters count as strong. */
const STRONG_LOCAL_BILLIONS = 14;

/** Billions of parameters from a model name such as `qwen3.5:27b` or `gemma4-ats:12b`. */
export function localModelBillions(name: string | undefined): number | undefined {
  const match = name
    ?.toLowerCase()
    .match(/(\d+(?:\.\d+)?)b(?![a-z])/g)
    ?.at(-1);
  return match ? Number(match.slice(0, -1)) : undefined;
}

/**
 * Strong agents take reasoning-heavy work, weak ones take mechanical work.
 * Cloud CLIs are strong except Haiku; OpenCode's configured model is strong;
 * a local model is strong from 14B parameters up.
 */
export function agentTier(choice: AgentChoiceData): "strong" | "weak" {
  if (choice.local) {
    const size = localModelBillions(choice.model ?? choice.label);
    return size !== undefined && size >= STRONG_LOCAL_BILLIONS ? "strong" : "weak";
  }
  if (choice.backend === "claude-code" && /haiku/i.test(`${choice.model ?? ""} ${choice.label}`))
    return "weak";
  return "strong";
}

function localRoute(choice: AgentChoiceData): string {
  if (choice.model?.startsWith("ollama/"))
    return 'route_task preferred_model="ollama", model_name="' + choice.model.slice(7) + '"';
  return choice.canOrchestrate
    ? `route_task preferred_model="opencode", model_name="${choice.model ?? ""}"`
    : "run_local (Santaro's configured local model)";
}

/**
 * Fan-out orders for big jobs: many small, well-defined tasks, sent to local
 * models first. Works with or without OpenCode installed.
 */
export function localFanOut(available: AgentChoiceData[]): string[] {
  const locals = available.filter((choice) => choice.local);
  const opencode = available.find((choice) => choice.backend === "opencode" && !choice.local);
  const weakLocal = locals.filter((choice) => agentTier(choice) === "weak");
  const strongLocal = [
    ...(opencode ? [opencode] : []),
    ...locals.filter((choice) => agentTier(choice) === "strong"),
  ];
  const lines = [
    "Large projects: never hand the whole job to one worker. Split it into many small, well-defined tasks (one feature, file group, test suite or fix each, with exact files and a clear done-check) and delegate each one, round after round, until the project is finished. Keep routing new tasks as earlier ones finish.",
    "Tiers: each roster entry is tagged [strong] or [weak]. Give weak agents mechanical, tightly specified work; give strong agents work that needs reasoning. Never send a weak agent a task that needs design decisions.",
  ];
  if (weakLocal.length)
    lines.push(
      `Weak local models (${weakLocal.map((choice) => `${choice.label} via ${localRoute(choice)}`).join("; ")}): send them every mechanical task: renames, boilerplate, single-function edits, tests for given behaviour, formatting, doc updates, summaries. Run several in parallel; they are free.`,
    );
  if (strongLocal.length)
    lines.push(
      `Strong local models (${strongLocal.map((choice) => `${choice.label} via ${choice === opencode ? 'route_task preferred_model="opencode" with no model' : localRoute(choice)}`).join("; ")}): send them well-defined tasks that need more reasoning: a multi-file change with a clear spec, a module implementation, a bug fix with a known reproduction. Run at most ${MAX_LARGE_LOCAL} strong-local tasks at once; queue the rest or give them to other workers.`,
    );
  if (locals.length && !opencode)
    lines.push(
      "OpenCode is not installed: local models run only through run_local, one goal per call. Pick the strong or weak tier by the task and say which model you meant in baton.title.",
    );
  lines.push(
    locals.length || opencode
      ? "Use strong cloud agents only for planning, ambiguous design, or work a local model failed twice; use weak cloud agents (such as Haiku) for small tasks when no local model fits."
      : "With no local model selected, use weak cloud agents (such as Haiku) for small, well-specified tasks and strong ones for the rest.",
  );
  return lines;
}

function conversationPrompt(run: Run, message: string, events: BatonEvent[]): string {
  if (run.externalSessionId || (run.agent === "claude-code" && run.resumed) || events.length < 2)
    return message;
  // The current prompt is recorded just before execute; omit it from the prior turns.
  const previous = events
    .slice(0, -1)
    .filter((event) => event.kind === "prompt" || event.kind === "reply")
    .slice(-20);
  if (previous.length === 0) return message;
  const transcript = previous
    .map((event) => `${event.kind === "prompt" ? "User" : "Assistant"}: ${event.text}`)
    .join("\n\n");
  return `Previous conversation:\n${transcript.slice(-40_000)}\n\nUser: ${message}`;
}

/** A stale-build warning for the orchestrator's instructions, when there is one. */
function versionField(): { versionWarning?: string } {
  const warning = currentVersionWarning();
  return warning === undefined ? {} : { versionWarning: warning };
}
