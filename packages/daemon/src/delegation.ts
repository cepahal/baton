import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  type AgentChoiceData,
  AgentSelectionUpdate,
  type BatonEvent,
  createCliStreamParser,
  DEFAULT_LOCAL_ID,
  DEFAULT_LOCAL_MODEL,
  DelegationHandoffRequest,
  type DelegationPicks,
} from "@baton/core";
import { z } from "zod";
import {
  agentCommand,
  availableAgentChoices,
  conversationChoice,
  runsAlone,
} from "./agent-catalog.js";
import { type AgentCommand, agentlinkHome, readService } from "./agentlink.js";
import { isDirectLoopback } from "./auth.js";
import type { Run } from "./conversation-store.js";
import {
  chainValue,
  type DelegationFlow,
  plannedFlow,
  routerBinary,
  userFlow,
  userWorkers,
} from "./delegation-flow.js";
import { affectedBy, handoffPrompt, openConversations, takeOver } from "./delegation-handoff.js";
import { registerDelegationOrder } from "./delegation-order-store.js";
import type { BatonApp } from "./handoff-routes.js";
import type { LocalSessions } from "./local-sessions.js";
import { NETWORK_SERVER, NETWORK_TOOLS, networkServer } from "./network-mcp.js";
import {
  buildLaunchPlan,
  finalReply,
  type LaunchPlan,
  externalSessionId as readExternalSessionId,
} from "./orchestrator-runner.js";
import { ensureSantaroModels, refreshSantaroModels, santaroModels } from "./santaro-models.js";
import { santaroServer } from "./santaro-server.js";
import { runSantaroWorker } from "./santaro-worker.js";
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
  directory: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine((p) => isAbsolute(p) && isDirectory(p))
    .optional(),
  project: Project.optional(),
  orchestratorOnly: z.boolean().optional(),
  message: z.string().trim().min(1).max(32000),
  session: z.uuid().optional(),
  agent: z
    .enum(["claude-code", "codex", "cursor", "amp", "opencode", "antigravity", "ollama"])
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

const CMD_UNREPRESENTABLE = /[\r\n\0]/;
const CMD_LINE_LIMIT = 8000;

function escapeCmdToken(value: string): string {
  const quoted = `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  const meta = /[()!^"<>&|]/g;
  return quoted
    .replace(meta, "^$&")
    .replace(meta, "^$&")
    .replace(/%(?!\^)/g, "%^");
}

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

const DIRECT_INSTRUCTIONS =
  "Delegation is off. Handle this request yourself with your own tools: do not delegate, start workers or subagents, or use Santaro. If you cannot perform an action, explain the limitation.";

const DELEGATE_NOW =
  "You have not delegated anything yet, and delegation is on. Hand at least one bounded task to the next agent in the flow with route_task now (a remaining change, tests, or a review of your work), wait for it, check the result, then give your final answer. If no agent can take it, begin your reply with [INPUT] and say why.";

const NEEDS_INPUT = /^\s*\[INPUT\]/i;

export function registerDelegation(app: BatonApp, catalog: LocalSessions) {
  void refreshSantaroModels();
  const store = catalog.conversations;
  const plans = new Map<string, DelegationFlow & { task: string }>();
  const { current: delegationOrder, save: saveDelegationOrder } = registerDelegationOrder(
    app,
    store.directory ? join(dirname(store.directory), "delegation-order.json") : undefined,
    () => catalog.agentPreferences.catalog().selected,
    () => latestPicks([...plans.values()].at(-1)),
  );
  const controller = new AbortController();
  const active = new Set<Promise<void>>();
  const working = new Map<string, Run>();
  app.addHook("onClose", async () => {
    controller.abort();
    await Promise.allSettled(active);
  });
  const vault = new ReferenceVault(
    store.directory ? `${store.directory.replace(/\.conversations$/, "")}.vault.json` : undefined,
  );

  const live = new Map<string, { text: string }>();

  function record(
    run: Run,
    kind: BatonEvent["kind"],
    text: string,
    child = kind === "reply",
    detail: NonNullable<BatonEvent["meta"]> = {},
  ) {
    const agent: BatonEvent["agent"] =
      run.agent === "codex"
        ? "codex"
        : run.agent === "cursor"
          ? "cursor"
          : run.agent === "antigravity"
            ? "agy"
            : run.agent === "opencode" || run.agent === "amp" || run.agent === "ollama"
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
        ...detail,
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

  async function projectTurn(run: Run, message: string, project: z.infer<typeof Project>) {
    const prompt = join(tmpdir(), "baton-task-" + randomUUID() + ".txt");
    try {
      const server = santaroServer();
      if (!server) throw new Error("Santaro is unavailable.");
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
          id === DEFAULT_LOCAL_ID
            ? DEFAULT_LOCAL_MODEL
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
        const result = await runSantaroWorker({
          server,
          args,
          cwd: project.directory,
          signal: controller.signal,
        });
        if (["failed", "timed_out", "incomplete", "unavailable"].includes(result.status)) {
          const reason = id + " — " + (result.reason ?? result.status);
          errors.push(reason);
          record(run, "system", reason);
          continue;
        }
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

  async function flowFor(
    run: Run,
    message: string,
    answering: boolean,
    context: {
      server: AgentCommand;
      orchestrator: AgentChoiceData;
      available: AgentChoiceData[];
      selected: ReadonlySet<string>;
    },
  ): Promise<DelegationFlow> {
    const workers = userWorkers(delegationOrder(), context.orchestrator.id);
    if (workers.length > 0) return userFlow(workers, context.available, context.selected);
    const previous = answering ? plans.get(run.id) : undefined;
    if (previous) return previous;
    const flow = await plannedFlow({
      ...context,
      cwd: run.cwd,
      task: message,
      signal: controller.signal,
    });
    plans.delete(run.id);
    plans.set(run.id, { ...flow, task: run.title });
    const names = flow.steps.map((step) => step.label).join(" -> ");
    record(run, "system", `Qwen's delegation plan: ${names}. ${flow.reason ?? ""}`);
    return flow;
  }

  function activity(run: Run) {
    if (run.agent !== "claude-code" && run.agent !== "codex") return undefined;
    const parser = createCliStreamParser(run.agent);
    return (line: string) => {
      for (const step of parser.push(line)) {
        if (step.type === "partial") live.set(run.id, { text: step.text });
        else {
          live.delete(run.id);
          record(run, step.kind, step.text, true, { ...step.meta, activity: true });
        }
      }
    };
  }

  function launch(plan: LaunchPlan, cwd: string, label: string, watch?: (line: string) => void) {
    return new Promise<string>((accept, reject) => {
      const spawnSpec = resolveSpawnSpec(plan.command, plan.args, process.platform, plan.env);
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd,
        windowsHide: true,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        signal: controller.signal,
        env: plan.env,
      });
      let stdout = "",
        stderr = "",
        partialLine = "";
      const fail = (error: unknown) => {
        child.kill();
        reject(error);
      };
      const keep = (line: string) => {
        try {
          watch?.(line);
        } catch (error) {
          fail(error);
        }
        if (!line.startsWith('{"type":"stream_event"')) stdout += `${line}\n`;
      };
      child.once("error", reject);
      child.stdin.on("error", () => {});
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (partialLine + chunk).split("\n");
        partialLine = lines.pop() ?? "";
        for (const line of lines) keep(line);
        if (stdout.length + partialLine.length > 32_000_000)
          fail(new Error("The orchestrator response was too large."));
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });
      child.once("close", (code) => {
        if (partialLine) keep(partialLine);
        if (code === 0) return accept(stdout);
        reject(new Error(stderr || stdout.slice(-1500) || `${label} exited with code ${code}`));
      });
      child.stdin.end(plan.input);
    });
  }

  async function localTurn(run: Run, message: string, model: string): Promise<string> {
    const server = santaroServer();
    if (!server) throw new Error("Santaro is not installed or has not registered yet.");
    const prompt = join(tmpdir(), `baton-local-${randomUUID()}.txt`);
    const history = store.records.get(run.id)?.events ?? [];
    writeFileSync(prompt, conversationPrompt(run, message, history), { mode: 0o600, flag: "wx" });
    try {
      const result = await runSantaroWorker({
        server,
        args: [
          "delegate",
          "--dir",
          run.cwd,
          "--prompt-file",
          prompt,
          "--model",
          "ollama",
          "--model-name",
          model.replace(/^ollama\//, ""),
          "--standalone",
          "--no-failover",
        ],
        cwd: run.cwd,
        signal: controller.signal,
      });
      if (result.status !== "completed")
        throw new Error(result.reason ?? result.latest?.answer ?? result.status);
      return result.latest?.answer || "Completed";
    } finally {
      unlinkSync(prompt);
    }
  }

  async function execute(run: Run, message: string, answering = false) {
    const temporaryFiles: string[] = [];
    let label = run.model;
    try {
      await ensureSantaroModels();
      const available = availableAgentChoices();
      const choice = conversationChoice(available, run);
      if (!choice)
        throw new Error(
          santaroModels().error ??
            `Santaro does not report ${run.agent} · ${run.model}, so this conversation cannot continue.`,
        );
      label = choice.label;
      if (choice.backend === "ollama" && run.orchestratorOnly) {
        const answer = await localTurn(run, message, run.model);
        delete run.reread;
        run.state = "ready";
        record(run, "reply", answer);
        return;
      }
      if (!choice.canOrchestrate)
        throw new Error(
          "A local model works alone: turn delegation off, or put a cloud model first in Settings → Delegation order.",
        );
      const reference = await vault.current();
      const router = run.orchestratorOnly ? undefined : santaroServer();
      if (!run.orchestratorOnly && !router)
        throw new Error("Santaro is not installed or has not registered yet.");
      const selectedIds = new Set(run.selectedAgents);
      const current = new Set(catalog.agentPreferences.catalog(available).selected);
      const flow = router
        ? await flowFor(run, message, answering, {
            server: router,
            orchestrator: choice,
            available,
            selected: new Set([...selectedIds].filter((id) => current.has(id))),
          })
        : undefined;
      const instructions = flow
        ? orchestratorInstructions(run, reference, { orchestrator: choice, flow }) +
          (run.project
            ? `\nProject: ${run.project.directory}. ${run.project.files ? `Edit only: ${run.project.files}.` : ""} ${run.project.reads ? `Read-only paths: ${run.project.reads}.` : ""} ${run.project.test ? `Run python ${run.project.test} to verify.` : ""}`
            : "")
        : [DIRECT_INSTRUCTIONS, vaultInstructions(reference, false)].filter(Boolean).join("\n");
      const receipt = flow
        ? join(tmpdir(), `baton-${run.id}-${randomUUID()}.delegated`)
        : undefined;
      if (receipt) temporaryFiles.push(receipt);
      const flowEnv =
        flow && receipt
          ? {
              SANTARO_CHAIN: chainValue(flow),
              SANTARO_RECEIPT: receipt,
              SANTARO_ORCHESTRATOR_ID: run.id,
            }
          : {};

      const ask = async (text: string) => {
        const fileBase = join(tmpdir(), `baton-${run.id}-${randomUUID()}`);
        const plan = buildLaunchPlan({
          run,
          choice,
          router: router && { ...router, env: { ...router.env, ...flowEnv } },
          instructions,
          message: text,
          command: agentCommand(run.agent),
          files: {
            result: `${fileBase}.txt`,
            config: `${fileBase}.json`,
            prompt: `${fileBase}.md`,
          },
          env: flowEnv,
          ...extraServers(reference, receipt),
          ...versionField(),
        });
        temporaryFiles.push(...plan.files.map((file) => file.path));
        if (plan.resultFile) temporaryFiles.push(plan.resultFile);
        for (const file of plan.files) writeFileSync(file.path, file.contents, { mode: 0o600 });
        const output = await launch(plan, run.cwd, label, activity(run));
        const outputFile =
          plan.resultFile && existsSync(plan.resultFile)
            ? readFileSync(plan.resultFile, "utf8")
            : undefined;
        const parsed = finalReply(run.agent, output, outputFile);
        if (parsed.error) throw new Error(parsed.error);
        const answer = parsed.reply.trim();
        if (!answer) throw new Error("The orchestrator returned an empty response.");
        run.externalSessionId = readExternalSessionId(run.agent, output) ?? run.externalSessionId;
        run.resumed = true;
        delete run.reread;
        return answer;
      };

      const idle = (answer: string) =>
        receipt !== undefined && !NEEDS_INPUT.test(answer) && !delegated(receipt);
      let reply = await ask(
        conversationPrompt(run, message, store.records.get(run.id)?.events ?? []),
      );
      if (receipt && !NEEDS_INPUT.test(reply) && !existsSync(receipt)) {
        record(run, "reply", reply);
        throw new Error(
          "Santaro never opened the delegation record, so nothing can be confirmed as delegated. Rebuild and restart Santaro (this Baton needs a newer build), or check that the orchestrator CLI started Santaro's MCP server.",
        );
      }
      if (idle(reply)) {
        record(run, "system", `${label} delegated nothing; asking it to delegate.`);
        const continues = run.agent === "claude-code" || run.externalSessionId !== undefined;
        reply = await ask(
          continues
            ? DELEGATE_NOW
            : `Original request:\n${message}\n\nYour previous answer:\n${reply.slice(-20_000)}\n\n${DELEGATE_NOW}`,
        );
        if (idle(reply)) {
          record(run, "reply", reply);
          throw new Error(
            `${label} finished without delegating anything, although delegation is on. Turn delegation off to let it work alone.`,
          );
        }
      }
      run.state = NEEDS_INPUT.test(reply) ? "waiting" : "ready";
      record(run, "reply", reply.replace(/^\s*\[INPUT\]\s*/i, ""));
    } catch (error) {
      run.state = "failed";
      record(run, "system", error instanceof Error ? error.message : `Could not run ${label}.`);
    } finally {
      live.delete(run.id);
      for (const file of temporaryFiles) {
        try {
          unlinkSync(file);
        } catch {}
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
    const runs = store.list().map((run) => {
      const current = live.get(run.id);
      return current ? { ...run, activity: current } : run;
    });
    return reply.header("cache-control", "no-store").send({ version: 1, runs });
  });
  app.get("/local/agents", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    await ensureSantaroModels();
    return reply.header("cache-control", "no-store").send(catalog.agentPreferences.catalog());
  });
  app.put("/local/agents", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const input = AgentSelectionUpdate.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid agent selection." });
    await ensureSantaroModels();
    try {
      return reply.send(catalog.agentPreferences.update(input.data));
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : "Invalid agent selection.",
      });
    }
  });
  app.post("/local/delegation-handoff", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const body = DelegationHandoffRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Invalid delegation order." });
    await ensureSantaroModels();
    const available = availableAgentChoices();
    const { order, confirmed } = body.data;
    const runs = openConversations(store.records.values()).map(
      ({ run }) => working.get(run.id) ?? run,
    );
    const affected = affectedBy(delegationOrder(), order, runs, available);
    for (const { run, lead } of affected) {
      if (lead === undefined) continue;
      const choice = available.find((candidate) => candidate.id === lead && candidate.available);
      if (!choice || !(run.orchestratorOnly ? runsAlone(choice) : choice.canOrchestrate))
        return reply.code(400).send({
          error: `${choice?.label ?? lead} cannot take over “${run.title}”: ${choice ? "a local model cannot lead a delegation" : "it is not available"}.`,
        });
    }
    if (affected.length > 0 && !confirmed)
      return reply.send({
        status: "confirm",
        delegations: affected.map(({ run }) => ({ id: run.id, title: run.title })),
      });
    if (!(await saveDelegationOrder(order)))
      return reply.code(400).send({ error: "Choose a selected agent model." });
    for (const { run, lead } of affected) {
      run.selectedAgents = [...new Set([...run.selectedAgents, ...order])];
      if (lead !== undefined) {
        const current = conversationChoice(available, run);
        if (current?.id === lead) delete run.handoff;
        else run.handoff = lead;
      }
      const label = available.find((choice) => choice.id === lead)?.label;
      record(
        run,
        "system",
        label
          ? `Handoff: ${label} takes over on the next turn and rereads the whole context.`
          : "The delegation order changed. It applies from the next turn.",
      );
    }
    return reply.send({ status: "saved", order });
  });
  app.post("/local/delegation", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const body = Turn.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "Invalid delegation message or settings." });
    const { session, message, agent, model, effort, selectedAgents, project } = body.data;
    await ensureSantaroModels();
    const available = availableAgentChoices();
    const configured = catalog.agentPreferences.catalog(available);
    const selected = selectedAgents ?? configured.selected;
    if (selected.some((id) => !configured.selected.includes(id))) {
      return reply.code(400).send({ error: "Choose agents from the saved selection." });
    }
    let run: Run | undefined;
    const cwd = body.data.directory ?? process.cwd();
    if (session) {
      run = store.records.get(session)?.run;
      if (!run) return reply.code(404).send({ error: "This conversation is no longer active." });
    } else if (project) {
      const first = delegationOrder()[0];
      const choice = available.find((candidate) => candidate.id === first && candidate.available);
      if (!choice || !runsAlone(choice) || !selected.includes(choice.id))
        return reply.code(400).send({
          error:
            santaroModels().error ??
            "Choose an available first model in Settings → Delegation order.",
        });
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
      const usable = body.data.orchestratorOnly
        ? choice && runsAlone(choice)
        : choice?.canOrchestrate;
      if (!choice || !usable || !selected.includes(choice.id) || !choice.efforts.includes(effort)) {
        return reply.code(400).send({
          error: santaroModels().error ?? "Choose an installed orchestrator and supported effort.",
        });
      }
      run = {
        id: randomUUID(),
        cwd,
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
    const answering = run.state === "waiting";
    const successor = run.handoff
      ? available.find((choice) => choice.id === run?.handoff && choice.available)
      : undefined;
    if (run.handoff && !successor)
      return reply.code(400).send({
        error: `${run.handoff} was going to take over but is no longer available. Choose another model in Settings → Delegation order.`,
      });
    const next: Run = { ...(successor ? takeOver(run, successor) : run), state: "running" };
    if (successor && plans.get(run.id)?.steps.some((step) => step.id === successor.id))
      plans.delete(run.id);
    working.set(next.id, next);
    record(next, "prompt", message);
    if (next.promptSession) {
      record(next, "system", `Running ${next.model}`);
      record(next, "system", `Starting ${next.model} session`, true, { activity: true });
    }
    const job = (
      next.project && next.model === "Santaro"
        ? projectTurn(next, message, Project.parse(next.project))
        : execute(next, message, answering)
    ).catch((error) => {
      app.log.error({ err: error }, "Could not save the orchestrator response");
    });
    active.add(job);
    void job.finally(() => {
      active.delete(job);
      working.delete(next.id);
    });
    return reply.code(202).send({ id: run.id });
  });
}

function delegated(receipt: string): boolean {
  return existsSync(receipt) && readFileSync(receipt, "utf8").trim() !== "";
}

function latestPicks(
  plan: (DelegationFlow & { task: string }) | undefined,
): DelegationPicks | undefined {
  return (
    plan && {
      task: plan.task,
      reason: plan.reason ?? "",
      agents: plan.steps.map((step) => ({
        id: step.id,
        label: step.label,
        local: step.backend === "ollama",
      })),
    }
  );
}

export function orchestratorInstructions(
  run: Pick<Run, "id" | "cwd">,
  reference: Reference,
  context: { orchestrator?: AgentChoiceData; flow: DelegationFlow },
): string {
  const { steps, reason } = context.flow;
  const lead = context.orchestrator?.label ?? "Orchestrator";
  const isLocal = (step: DelegationFlow["steps"][number]) =>
    step.backend === "ollama" || step.backend === "opencode";
  const reachable = steps.filter((step, index) => index === 0 || isLocal(step));
  return [
    "Act as the user's Santaro orchestrator and work autonomously until the request is done.",
    "Delegation is on. Your job is to plan, delegate and review, so do as little of the work yourself as you can. Before your final reply you must have delegated at least one task with route_task, however small the request.",
    `Current orchestrator: ${lead}. Delegation flow: ${[lead, ...steps.map((step) => step.label)].join(" -> ")}.`,
    reason ? `Santaro's classifier chose this flow for the task: ${reason}.` : "",
    "You can delegate to:",
    ...reachable.map(
      (step) =>
        `- ${step.label}: preferred_model="${step.backend}"${step.model ? `, model_name="${step.model}"` : ""}${isLocal(step) ? " (local and small: give it one concrete piece of work and a clear done check, and list every file it edits in `files`, because it can write nothing else)" : ""}`,
    ),
    "Santaro enforces this flow and refuses other models. Every worker is told which agent sits below it and delegates further itself.",
    `Use ${run.cwd} as the default working_dir. Set baton.orchestrator_id to ${run.id} on every route_task and run_local, and give each a short baton.title.`,
    "Parallel work: start independent tasks with async_mode=true. In `files`, list the paths each task will edit, in `reads` the paths it relies on, and in `intents` paths it may touch later. Santaro leases these claims: disjoint tasks share the folder, and overlapping writers in a git repository run at the same time in isolated worktrees that merge back when they finish (outside git they run one after another). Check list_claims to split work so it rarely overlaps. Set read_only for research or review. Put an earlier task's ID in baton.depends_on when a task builds on it.",
    "Conflicts: a task whose isolated changes no longer apply ends with status `conflict` and keeps its patch. Settle it with integrate_task: retry once the other work is in, three_way to merge with conflict markers and then route a task to resolve them, or discard and re-route.",
    `For a task with independent parts, split it and delegate the parts. A session can start as many tasks as useful, but run no more than ${MAX_LARGE_LOCAL} local-model tasks at once. Wait for delegated work and integrate the results before finishing.`,
    "Waiting: call wait_for_tasks with the IDs you started and call it again until every task has finished. Never stop to ask whether to keep waiting. Your Santaro server stops when your reply ends, killing unfinished tasks, so never end a reply while tasks you started are running unless you cancel them first.",
    "Monitoring: wait_for_tasks returns early on new errors or a stall, with a local model's progress note. Cancel a task with cancel_task when it is stuck or going the wrong way, then re-route the remaining work.",
    "If no agent in the flow can take the work (unavailable or at quota), do not do it yourself: begin your reply with [INPUT], say what is unavailable and ask how to proceed. Ask before force_override=true.",
    "Verification: after code changes, run the project's checks with run_local (for example `pnpm check`), passing the finished task IDs in baton.depends_on. If checks fail, route a fix and verify again.",
    "Review: read the workers' changes yourself before you report. Fix problems by routing another task.",
    "Reading results: digests carry each worker's trimmed final answer. Use get_task_status with verbose=true only when a digest is not enough.",
    vaultInstructions(reference),
    "Stop and begin your final reply with [INPUT] followed by one question only when you need a decision only the user can make. Otherwise finish the work and report what changed, what was verified, and anything left.",
  ]
    .filter(Boolean)
    .join("\n");
}

function extraServers(reference: Reference, receipt: string | undefined) {
  const servers: Record<string, AgentCommand> = {};
  const tools: string[] = [];
  if (reference.graph) {
    servers[KEEGAN_SERVER] = reference.graph;
    tools.push(...KEEGAN_TOOLS);
  }
  const network = receipt ? networkServer() : undefined;
  if (network && receipt) {
    servers[NETWORK_SERVER] = { ...network, env: { ...network.env, SANTARO_RECEIPT: receipt } };
    tools.push(...NETWORK_TOOLS);
  }
  return tools.length ? { extraServers: servers, extraAllowedTools: tools } : {};
}

export const MAX_LARGE_LOCAL = 2;
const STRONG_LOCAL_BILLIONS = 14;

export function localModelBillions(name: string | undefined): number | undefined {
  const match = name
    ?.toLowerCase()
    .match(/(\d+(?:\.\d+)?)b(?![a-z])/g)
    ?.at(-1);
  return match ? Number(match.slice(0, -1)) : undefined;
}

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
  if (run.reread) return handoffPrompt(run, message, events);
  if (run.externalSessionId || (run.agent === "claude-code" && run.resumed) || events.length < 2)
    return message;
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

function versionField(): { versionWarning?: string } {
  const warning = currentVersionWarning();
  return warning === undefined ? {} : { versionWarning: warning };
}
