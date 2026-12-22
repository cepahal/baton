import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { AgentChoiceData, DelegationOrder } from "@baton/core";
import { z } from "zod";
import type { AgentCommand } from "./agentlink.js";

const BUILT_IN_LOCAL = "ollama:qwen3.5:4b";
const BUILT_IN_LOCAL_MODEL = "qwen3.5:4b";
const MAX_LAYERS = 8;

const Layer = z.object({
  id: z.string().min(1),
  backend: z.enum(["claude", "codex", "agy", "opencode", "ollama"]),
  model: z.string().min(1).optional(),
});
type Layer = z.infer<typeof Layer>;

const Plan = z.object({
  intermediate: Layer.nullable(),
  local: Layer.nullable(),
  reason: z.string(),
});

export type FlowStep = Layer & { label: string };
export type DelegationFlow = { steps: FlowStep[]; reason?: string };

export function flowStep(id: string, choice: AgentChoiceData | undefined): FlowStep | undefined {
  const label = choice?.label ?? `Local · ${BUILT_IN_LOCAL_MODEL}`;
  if (choice?.model?.startsWith("ollama/"))
    return { id, label, backend: "ollama", model: choice.model.slice("ollama/".length) };
  if (id === BUILT_IN_LOCAL) return { id, label, backend: "ollama", model: BUILT_IN_LOCAL_MODEL };
  const backend = choice && santaroBackend(choice.backend);
  if (!choice || !backend) return undefined;
  return { id, label, backend, ...(choice.model ? { model: choice.model } : {}) };
}

function santaroBackend(backend: AgentChoiceData["backend"]): Layer["backend"] | undefined {
  switch (backend) {
    case "claude-code":
      return "claude";
    case "codex":
      return "codex";
    case "antigravity":
      return "agy";
    case "opencode":
      return "opencode";
    case "ollama":
      return "ollama";
    default:
      return undefined;
  }
}

export function userWorkers(order: DelegationOrder, orchestratorId: string): string[] {
  return order.filter((id) => id !== orchestratorId);
}

export function userFlow(
  workers: string[],
  available: AgentChoiceData[],
  selected: ReadonlySet<string>,
): DelegationFlow {
  const steps = workers.map((id) => {
    const choice = available.find((candidate) => candidate.id === id && candidate.available);
    const usable = id === BUILT_IN_LOCAL || (choice && selected.has(id));
    const step = usable ? flowStep(id, choice) : undefined;
    if (step) return step;
    throw new Error(
      `${choice?.label ?? id} is in your delegation order but cannot be used: it is not installed, not selected, or cannot take delegated work. Change it in Settings → Delegation order.`,
    );
  });
  if (steps.length > MAX_LAYERS)
    throw new Error(`A delegation flow can have at most ${MAX_LAYERS} agents after the first.`);
  return { steps };
}

export function chainValue(flow: DelegationFlow): string {
  return JSON.stringify(
    flow.steps.map(({ backend, model }) => ({ backend, ...(model ? { model } : {}) })),
  );
}

export function routerBinary(server: AgentCommand): string {
  const binary = /^santaro(\.exe)?$/i.test(basename(server.command))
    ? join(dirname(server.command), `santaro-router${extname(server.command)}`)
    : server.command;
  if (!existsSync(binary)) throw new Error(`Santaro router missing: ${binary}`);
  return binary;
}

export async function plannedFlow(options: {
  server: AgentCommand;
  cwd: string;
  task: string;
  orchestrator: AgentChoiceData;
  available: AgentChoiceData[];
  selected: ReadonlySet<string>;
  signal: AbortSignal;
}): Promise<DelegationFlow> {
  const { orchestrator, selected } = options;
  const workers = options.available.flatMap((choice) => {
    const step =
      choice.available && selected.has(choice.id) ? flowStep(choice.id, choice) : undefined;
    return step ? [step] : [];
  });
  const lead = flowStep(orchestrator.id, orchestrator);
  const request = {
    task: options.task,
    orchestrator: {
      id: orchestrator.id,
      backend: lead?.backend ?? "opencode",
      ...(orchestrator.model ? { model: orchestrator.model } : {}),
    },
    workers: workers.map(({ id, backend, model }) => ({
      id,
      backend,
      ...(model ? { model } : {}),
    })),
  };
  const output = await askRouter(options, JSON.stringify(request));
  let answer: unknown;
  try {
    answer = JSON.parse(output);
  } catch {
    answer = undefined;
  }
  const plan = Plan.safeParse(answer);
  if (!plan.success)
    throw new Error("Santaro returned no delegation plan. Update Santaro to the latest build.");
  const steps = [plan.data.intermediate, plan.data.local].flatMap((layer) => {
    if (!layer) return [];
    const known = workers.find(
      (worker) => worker.backend === layer.backend && worker.model === layer.model,
    );
    return [known ?? { ...layer, label: `Local · ${layer.model ?? layer.backend}` }];
  });
  if (steps.length === 0) throw new Error("Santaro's delegation plan named no agent.");
  return { steps, reason: plan.data.reason };
}

function askRouter(
  options: { server: AgentCommand; cwd: string; signal: AbortSignal },
  input: string,
): Promise<string> {
  const binary = routerBinary(options.server);
  return new Promise((accept, reject) => {
    const child = execFile(
      binary,
      ["plan"],
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.server.env },
        windowsHide: true,
        signal: options.signal,
        timeout: 90_000,
        encoding: "utf8",
        maxBuffer: 1_000_000,
      },
      (error, stdout, stderr) => {
        if (!error) return accept(stdout);
        const detail = stderr.trim().slice(-600) || error.message;
        reject(new Error(`Santaro could not plan the delegation: ${detail}`));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}
