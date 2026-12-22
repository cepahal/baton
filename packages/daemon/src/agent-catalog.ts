import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AgentCatalog, type AgentChoiceData, AgentSelectionUpdate } from "@baton/core";
import { z } from "zod";
import {
  defaultFsProbe,
  type FsProbe,
  locateAgentCommands,
  resolveCommandPath,
  resolveLoginShellPath,
} from "./agent-locate.js";
import { type SantaroModels, santaroModels } from "./santaro-models.js";

const SavedPreferences = z.object({
  version: z.literal(1),
  known: z.array(z.string()),
  selected: z.array(z.string()),
  orchestrator: z.string().nullable(),
});
type Preferences = z.infer<typeof SavedPreferences>;

const PROVIDERS = {
  claude: { backend: "claude-code", name: "Claude Code" },
  codex: { backend: "codex", name: "Codex" },
  agy: { backend: "antigravity", name: "Antigravity" },
  ollama: { backend: "ollama", name: "Ollama" },
} as const;

const MAX_LOCAL_MODELS = 48;

function truncateLabel(label: string): string {
  return label.length <= 128 ? label : `${label.slice(0, 125)}...`;
}

export function commandOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fs: FsProbe = defaultFsProbe,
): boolean {
  const sep = platform === "win32" ? ";" : ":";
  const dirs = (env.PATH ?? env.Path ?? "").split(sep).filter(Boolean);
  return resolveCommandPath(command, env, platform, fs, dirs) !== undefined;
}

export function buildAgentChoices(
  models: SantaroModels,
  classifications: Readonly<Record<string, AgentChoiceData["classification"]>> = {},
): AgentChoiceData[] {
  let locals = 0;
  const listed = models.agents.flatMap((agent): AgentChoiceData[] => {
    const { backend } = PROVIDERS[agent.backend];
    const local = agent.backend === "ollama";
    if (local && (!agent.model || ++locals > MAX_LOCAL_MODELS)) return [];
    const model = local ? `ollama/${agent.model}` : agent.model;
    return [
      {
        id: `${backend}:${agent.model ?? "default"}`,
        backend,
        label: truncateLabel(agent.label),
        ...(model ? { model } : {}),
        local,
        canOrchestrate: !local,
        available: true,
        classification: "unknown",
        efforts: agent.efforts.slice(0, 8),
      },
    ];
  });
  const broken = models.problems.map((problem): AgentChoiceData => {
    const { backend, name } = PROVIDERS[problem.backend];
    return {
      id: `${backend}:unavailable`,
      backend,
      label: `${name} (unavailable)`,
      local: problem.backend === "ollama",
      canOrchestrate: false,
      available: false,
      installHint: problem.error.slice(0, 256),
      classification: "unknown",
      efforts: ["default"],
    };
  });
  return [...listed, ...broken].map((choice) => ({
    ...choice,
    classification: classifications[choice.id] ?? "unknown",
  }));
}

export function runsAlone(choice: AgentChoiceData): boolean {
  return choice.canOrchestrate || choice.backend === "ollama";
}

function modelClassifications(
  env: NodeJS.ProcessEnv,
): Record<string, AgentChoiceData["classification"]> {
  if (!env.BATON_MODEL_CLASSIFICATIONS) return {};
  try {
    const parsed: unknown = JSON.parse(env.BATON_MODEL_CLASSIFICATIONS);
    const result: Record<string, AgentChoiceData["classification"]> = {};
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    for (const [id, classification] of Object.entries(parsed)) {
      if (
        classification === "open" ||
        classification === "non-open" ||
        classification === "unknown"
      ) {
        result[id] = classification;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function availableAgentChoices(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
  platform: NodeJS.Platform = process.platform,
): AgentChoiceData[] {
  if (env === process.env && (platform === "darwin" || platform === "linux")) {
    void resolveLoginShellPath(env, platform);
  }
  return buildAgentChoices(santaroModels(env, now), modelClassifications(env));
}

export function conversationChoice(
  choices: readonly AgentChoiceData[],
  run: { agent: string; model: string },
): AgentChoiceData | undefined {
  const usable = choices.filter((choice) => choice.available && choice.backend === run.agent);
  const exact = usable.find((choice) => (choice.model ?? "default") === run.model);
  if (exact || run.model !== "default") return exact;
  const installed = usable.find((choice) => choice.canOrchestrate);
  if (!installed) return undefined;
  const { model: _listed, ...unpinned } = installed;
  return { ...unpinned, label: `${run.agent} · configured model`, local: false };
}

export class AgentPreferenceStore {
  #saved: Preferences | undefined;

  constructor(readonly file?: string) {
    if (!file) return;
    try {
      this.#saved = SavedPreferences.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      this.#saved = undefined;
    }
  }

  catalog(provided?: AgentChoiceData[]): z.infer<typeof AgentCatalog> {
    const failure = provided ? undefined : santaroModels().error;
    const choices = provided ?? availableAgentChoices();
    const selectableChoices = choices.filter((choice) => choice.available);
    const selectableIds = new Set(selectableChoices.map((choice) => choice.id));
    const known = new Set(this.#saved?.known ?? []);
    const newlyAvailable = selectableChoices
      .filter((choice) => !known.has(choice.id))
      .map((choice) => choice.id);
    const selected = this.#saved
      ? [
          ...new Set([
            ...this.#saved.selected.filter((id) => selectableIds.has(id)),
            ...newlyAvailable,
          ]),
        ]
      : selectableChoices.map((choice) => choice.id);
    const orchestratorChoices = selectableChoices.filter(
      (choice) => choice.canOrchestrate && selected.includes(choice.id),
    );
    const orchestrator =
      this.#saved?.orchestrator &&
      orchestratorChoices.some((choice) => choice.id === this.#saved?.orchestrator)
        ? this.#saved.orchestrator
        : (orchestratorChoices.find((choice) => choice.id === "claude-code:sonnet")?.id ??
          orchestratorChoices[0]?.id ??
          null);
    if (newlyAvailable.length || !this.#saved) {
      this.#persist({
        known: selectableChoices.map((choice) => choice.id),
        selected,
        orchestrator,
      });
    }
    return AgentCatalog.parse({
      available: choices,
      selected,
      orchestrator,
      ...(failure ? { error: failure } : {}),
    });
  }

  update(input: unknown, choices = availableAgentChoices()) {
    const parsed = AgentSelectionUpdate.parse(input);
    const selectableChoices = choices.filter((choice) => choice.available);
    const selectableIds = new Set(selectableChoices.map((choice) => choice.id));
    const selected = [...new Set(parsed.selected)];
    if (selected.some((id) => !selectableIds.has(id))) {
      throw new Error("Choose an installed agent.");
    }
    const orchestratorChoices = selectableChoices.filter(
      (choice) => choice.canOrchestrate && selected.includes(choice.id),
    );
    const current = this.catalog(choices);
    if (
      parsed.orchestrator !== undefined &&
      parsed.orchestrator !== null &&
      !orchestratorChoices.some((choice) => choice.id === parsed.orchestrator)
    ) {
      throw new Error("The orchestrator must be one of the selected agents.");
    }
    const keepCurrent = orchestratorChoices.some((choice) => choice.id === current.orchestrator);
    const orchestrator =
      parsed.orchestrator ??
      (keepCurrent ? current.orchestrator : undefined) ??
      orchestratorChoices[0]?.id ??
      null;
    this.#persist({
      known: selectableChoices.map((choice) => choice.id),
      selected,
      orchestrator,
    });
    return this.catalog(choices);
  }

  #persist(preferences: Omit<Preferences, "version">): void {
    this.#saved = { version: 1, ...preferences };
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.#saved), { mode: 0o600, flush: true });
    renameSync(temporary, this.file);
  }
}

export function agentCommand(
  backend: AgentChoiceData["backend"],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fs: FsProbe = defaultFsProbe,
): string {
  const located = locateAgentCommands(env, platform, fs).commands;
  switch (backend) {
    case "claude-code":
      return env.BATON_CLAUDE_BINARY ?? located.claude ?? "claude";
    case "codex":
      return located.codex ?? env.BATON_CODEX_BINARY ?? "codex";
    case "cursor":
      return env.BATON_CURSOR_BINARY ?? located.agent ?? located["cursor-agent"] ?? "cursor-agent";
    case "amp":
      return env.BATON_AMP_BINARY ?? located.amp ?? "amp";
    case "opencode":
      return env.BATON_OPENCODE_BINARY ?? located.opencode ?? "opencode";
    case "antigravity":
      return env.BATON_ANTIGRAVITY_BINARY ?? located.agy ?? "agy";
    case "ollama":
      return located.ollama ?? "ollama";
  }
}

export function mcpServerConfig(router: {
  command: string;
  args: string[];
  env: Record<string, string>;
}) {
  return {
    santaro: {
      type: "local" as const,
      command: router.command,
      args: router.args,
      environment: router.env,
    },
  };
}

export const tomlString = (value: string) => JSON.stringify(value);
export const tomlArray = (values: readonly string[]) => `[${values.map(tomlString).join(", ")}]`;
export const tomlInlineTable = (values: Record<string, string>) =>
  `{ ${Object.entries(values)
    .map(([key, value]) => `${JSON.stringify(key)} = ${tomlString(value)}`)
    .join(", ")} }`;
