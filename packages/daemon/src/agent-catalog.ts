import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { AgentCatalog, type AgentChoiceData, AgentSelectionUpdate } from "@baton/core";
import { z } from "zod";

const SavedPreferences = z.object({
  version: z.literal(1),
  known: z.array(z.string()),
  selected: z.array(z.string()),
  orchestrator: z.string().nullable(),
});
type Preferences = z.infer<typeof SavedPreferences>;

const DEFAULT_EFFORT = ["default"];
const CLAUDE_EFFORTS: Record<string, string[]> = {
  haiku: ["low", "medium", "high"],
  sonnet: ["low", "medium", "high", "xhigh"],
  opus: ["low", "medium", "high", "xhigh", "max"],
};
const CODEX_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
const OPENCODE_EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];
const ANTIGRAVITY_EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];

/**
 * Checks PATH without invoking a shell. The optional inputs make discovery
 * deterministic in unit tests and support the Windows CLI extensions.
 */
export function commandOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.PS1").split(";").filter(Boolean)
      : [""];
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = join(directory, command + extension);
      try {
        if (statSync(candidate).isFile()) return true;
      } catch {
        // PATH entries often contain commands for other platforms.
      }
    }
  }
  return false;
}

/** Pure catalog builder: commands represent CLIs found on PATH. */
export function buildAgentChoices(
  commands: readonly string[],
  localModels: readonly string[] = [],
  classifications: Readonly<Record<string, AgentChoiceData["classification"]>> = {},
): AgentChoiceData[] {
  const has = (name: string) => commands.includes(name);
  const choices: AgentChoiceData[] = [];
  if (has("claude")) {
    for (const model of ["haiku", "sonnet", "opus"]) {
      choices.push({
        id: `claude-code:${model}`,
        backend: "claude-code",
        label: `Claude Code · ${model[0]?.toUpperCase()}${model.slice(1)}`,
        model,
        local: false,
        canOrchestrate: true,
        classification: "unknown",
        efforts: CLAUDE_EFFORTS[model] ?? ["low", "medium", "high"],
      });
    }
  }
  if (has("codex")) {
    choices.push({
      id: "codex:default",
      backend: "codex",
      label: "Codex · configured model",
      local: false,
      canOrchestrate: true,
      classification: "unknown",
      efforts: CODEX_EFFORTS,
    });
  }
  if (has("agy")) {
    choices.push({
      id: "antigravity:default",
      backend: "antigravity",
      label: "Antigravity · configured model",
      local: false,
      canOrchestrate: true,
      classification: "unknown",
      efforts: ANTIGRAVITY_EFFORTS,
    });
  }
  if (has("agent") || has("cursor-agent")) {
    choices.push({
      id: "cursor:default",
      backend: "cursor",
      label: "Cursor Agent",
      local: false,
      canOrchestrate: true,
      classification: "unknown",
      efforts: DEFAULT_EFFORT,
    });
  }
  if (has("amp")) {
    choices.push({
      id: "amp:default",
      backend: "amp",
      label: "Amp · configured model",
      local: false,
      canOrchestrate: true,
      classification: "unknown",
      efforts: ["default", "fast"],
    });
  }
  if (has("opencode")) {
    choices.push({
      id: "opencode:default",
      backend: "opencode",
      label: "OpenCode · configured model",
      local: false,
      canOrchestrate: true,
      classification: "unknown",
      efforts: OPENCODE_EFFORTS,
    });
    for (const model of localModels.slice(0, 48)) {
      choices.push({
        id: `opencode:ollama/${model}`,
        backend: "opencode",
        label: `Local · ${model}`,
        model: `ollama/${model}`,
        local: true,
        canOrchestrate: true,
        classification: "unknown",
        efforts: OPENCODE_EFFORTS,
      });
    }
  } else if (has("ollama")) {
    // Ollama itself is available as a local worker through Santaro's run_local
    // tool. OpenCode is the CLI bridge required to use one as an orchestrator.
    for (const model of localModels.slice(0, 48)) {
      choices.push({
        id: `ollama:${model}`,
        backend: "opencode",
        label: `Local · ${model}`,
        model: `ollama/${model}`,
        local: true,
        canOrchestrate: false,
        classification: "unknown",
        efforts: OPENCODE_EFFORTS,
      });
    }
  }
  return choices.map((choice) => ({
    ...choice,
    classification: classifications[choice.id] ?? "unknown",
  }));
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

function installedCommands(env: NodeJS.ProcessEnv): string[] {
  const overrides: Record<string, string | undefined> = {
    claude: env.BATON_CLAUDE_BINARY,
    codex: env.BATON_CODEX_BINARY,
    agent: env.BATON_CURSOR_BINARY,
    amp: env.BATON_AMP_BINARY,
    opencode: env.BATON_OPENCODE_BINARY,
    agy: env.BATON_ANTIGRAVITY_BINARY,
    ollama: env.BATON_OLLAMA_BINARY,
  };
  const candidates = [
    "claude",
    "codex",
    "agy",
    "agent",
    "cursor-agent",
    "amp",
    "opencode",
    "ollama",
  ];
  return candidates.filter((command) => {
    const override = overrides[command];
    return (
      (override !== undefined && (existsSync(override) || commandOnPath(override, env))) ||
      commandOnPath(command, env)
    );
  });
}

function localOllamaModels(env: NodeJS.ProcessEnv): string[] {
  const binary = env.BATON_OLLAMA_BINARY ?? "ollama";
  if (!existsSync(binary) && !commandOnPath(binary, env)) return [];
  const result = spawnSync(env.BATON_OLLAMA_BINARY ?? "ollama", ["list"], {
    encoding: "utf8",
    timeout: 2500,
    windowsHide: true,
    env,
  });
  if (result.status !== 0 || result.error) return [];
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((name) => /^[\w.-]+(?::[\w.-]+)?$/.test(name));
}

let cached: { at: number; key: string; choices: AgentChoiceData[] } | undefined;

/** Detects installed coding CLIs and Ollama models on this machine. */
export function availableAgentChoices(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): AgentChoiceData[] {
  const key = [
    env.PATH ?? env.Path ?? "",
    env.PATHEXT ?? "",
    env.BATON_CLAUDE_BINARY ?? "",
    env.BATON_CODEX_BINARY ?? "",
    env.BATON_CURSOR_BINARY ?? "",
    env.BATON_AMP_BINARY ?? "",
    env.BATON_OPENCODE_BINARY ?? "",
    env.BATON_ANTIGRAVITY_BINARY ?? "",
    env.BATON_MODEL_CLASSIFICATIONS ?? "",
    env.BATON_OLLAMA_BINARY ?? "",
  ].join("\0");
  if (cached && cached.key === key && now - cached.at < 30_000) return cached.choices;
  const commands = installedCommands(env);
  const localModels = commands.includes("ollama") ? localOllamaModels(env) : [];
  cached = {
    at: now,
    key,
    choices: buildAgentChoices(commands, localModels, modelClassifications(env)),
  };
  return cached.choices;
}

/** Per-machine selection shared by the desktop composer and embedded MCP panel. */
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

  catalog(choices = availableAgentChoices()): z.infer<typeof AgentCatalog> {
    const availableIds = new Set(choices.map((choice) => choice.id));
    const known = new Set(this.#saved?.known ?? []);
    const newlyAvailable = choices
      .filter((choice) => !known.has(choice.id))
      .map((choice) => choice.id);
    const selected = this.#saved
      ? [
          ...new Set([
            ...this.#saved.selected.filter((id) => availableIds.has(id)),
            ...newlyAvailable,
          ]),
        ]
      : choices.map((choice) => choice.id);
    const orchestratorChoices = choices.filter(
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
      this.#persist({ known: choices.map((choice) => choice.id), selected, orchestrator });
    }
    return AgentCatalog.parse({ available: choices, selected, orchestrator });
  }

  update(input: unknown, choices = availableAgentChoices()) {
    const parsed = AgentSelectionUpdate.parse(input);
    const availableIds = new Set(choices.map((choice) => choice.id));
    const selected = [...new Set(parsed.selected)];
    if (selected.some((id) => !availableIds.has(id))) throw new Error("Choose an installed agent.");
    const orchestratorChoices = choices.filter(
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
    this.#persist({ known: choices.map((choice) => choice.id), selected, orchestrator });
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

/** Agent CLI names used for process startup after discovery. */
export function agentCommand(
  backend: AgentChoiceData["backend"],
  env: NodeJS.ProcessEnv = process.env,
): string {
  switch (backend) {
    case "claude-code":
      return env.BATON_CLAUDE_BINARY ?? "claude";
    case "codex":
      return env.BATON_CODEX_BINARY ?? "codex";
    case "cursor":
      return env.BATON_CURSOR_BINARY ?? (commandOnPath("agent", env) ? "agent" : "cursor-agent");
    case "amp":
      return env.BATON_AMP_BINARY ?? "amp";
    case "opencode":
      return env.BATON_OPENCODE_BINARY ?? "opencode";
    case "antigravity":
      return env.BATON_ANTIGRAVITY_BINARY ?? "agy";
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

/** TOML string encoder for Codex's `-c key=value` runtime MCP overrides. */
export const tomlString = (value: string) => JSON.stringify(value);
export const tomlArray = (values: readonly string[]) => `[${values.map(tomlString).join(", ")}]`;
export const tomlInlineTable = (values: Record<string, string>) =>
  `{ ${Object.entries(values)
    .map(([key, value]) => `${JSON.stringify(key)} = ${tomlString(value)}`)
    .join(", ")} }`;
