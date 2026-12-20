import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AgentCatalog, type AgentChoiceData, AgentSelectionUpdate } from "@baton/core";
import { z } from "zod";
import {
  type DesktopAppBackend,
  defaultFsProbe,
  type FsProbe,
  getCachedLoginShellPath,
  locateAgentCommands,
  resolveCommandPath,
  resolveLoginShellPath,
} from "./agent-locate.js";
import {
  type DiscoveredLocalModel,
  getCachedLocalModels,
  localModelsCacheKey,
  refreshLocalModelsCache,
} from "./local-models.js";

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
export const CODEX_MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
] as const;
const OPENCODE_EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];
const ANTIGRAVITY_EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];

const DESKTOP_APP_UNAVAILABLE: Record<
  DesktopAppBackend,
  Pick<AgentChoiceData, "id" | "backend" | "label" | "efforts" | "installHint">
> = {
  "claude-code": {
    id: "claude-code:default",
    backend: "claude-code",
    label: "Claude Code (CLI missing)",
    efforts: ["low", "medium", "high"],
    installHint: "Install the Claude Code CLI (claude) or set BATON_CLAUDE_BINARY.",
  },
  codex: {
    id: "codex:default",
    backend: "codex",
    label: "Codex (CLI missing)",
    efforts: CODEX_EFFORTS,
    installHint: "Install the Codex CLI (npm i -g @openai/codex) or set BATON_CODEX_BINARY.",
  },
  cursor: {
    id: "cursor:default",
    backend: "cursor",
    label: "Cursor Agent (CLI missing)",
    efforts: DEFAULT_EFFORT,
    installHint: "Install cursor-agent (Cursor CLI) on PATH or set BATON_CURSOR_BINARY.",
  },
};

const MAX_LOCAL_MODELS = 48;

function truncateLabel(label: string): string {
  return label.length <= 128 ? label : `${label.slice(0, 125)}...`;
}

/**
 * Checks whether a command is discoverable on PATH without invoking a shell.
 * For full OS install-location probing (WindowsApps, .codex, Homebrew, nvm,
 * snap, bundled apps), use `locateAgentCommands` from `./agent-locate.js`.
 */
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

export type BuildAgentChoicesOptions = {
  desktopApps?: readonly DesktopAppBackend[];
  discoveredModels?: readonly DiscoveredLocalModel[];
};

/** Pure catalog builder: commands represent CLIs located on this machine. */
export function buildAgentChoices(
  commands: readonly string[],
  localModels: readonly string[] = [],
  classifications: Readonly<Record<string, AgentChoiceData["classification"]>> = {},
  options: BuildAgentChoicesOptions = {},
): AgentChoiceData[] {
  const has = (name: string) => commands.includes(name);
  const choices: AgentChoiceData[] = [];
  const desktopApps = new Set(options.desktopApps ?? []);

  if (has("claude")) {
    for (const model of ["haiku", "sonnet", "opus"]) {
      choices.push({
        id: `claude-code:${model}`,
        backend: "claude-code",
        label: `Claude Code · ${model[0]?.toUpperCase()}${model.slice(1)}`,
        model,
        local: false,
        canOrchestrate: true,
        available: true,
        classification: "unknown",
        efforts: CLAUDE_EFFORTS[model] ?? ["low", "medium", "high"],
      });
    }
  } else if (desktopApps.has("claude-code")) {
    const info = DESKTOP_APP_UNAVAILABLE["claude-code"];
    choices.push({
      id: info.id,
      backend: info.backend,
      label: info.label,
      local: false,
      canOrchestrate: false,
      available: false,
      ...(info.installHint ? { installHint: info.installHint } : {}),
      classification: "unknown",
      efforts: info.efforts,
    });
  }

  if (has("codex")) {
    choices.push({
      id: "codex:default",
      backend: "codex",
      label: "Codex · configured model",
      local: false,
      canOrchestrate: true,
      available: true,
      classification: "unknown",
      efforts: CODEX_EFFORTS,
    });
    for (const model of CODEX_MODELS) {
      choices.push({
        id: `codex:${model}`,
        backend: "codex",
        label: `Codex · ${model}`,
        model,
        local: false,
        canOrchestrate: true,
        available: true,
        classification: "unknown",
        efforts: CODEX_EFFORTS,
      });
    }
  } else if (desktopApps.has("codex")) {
    const info = DESKTOP_APP_UNAVAILABLE.codex;
    choices.push({
      id: info.id,
      backend: info.backend,
      label: info.label,
      local: false,
      canOrchestrate: false,
      available: false,
      ...(info.installHint ? { installHint: info.installHint } : {}),
      classification: "unknown",
      efforts: info.efforts,
    });
  }

  if (has("agy")) {
    choices.push({
      id: "antigravity:default",
      backend: "antigravity",
      label: "Antigravity · configured model",
      local: false,
      canOrchestrate: true,
      available: true,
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
      available: true,
      classification: "unknown",
      efforts: DEFAULT_EFFORT,
    });
  } else if (desktopApps.has("cursor")) {
    const info = DESKTOP_APP_UNAVAILABLE.cursor;
    choices.push({
      id: info.id,
      backend: info.backend,
      label: info.label,
      local: false,
      canOrchestrate: false,
      available: false,
      ...(info.installHint ? { installHint: info.installHint } : {}),
      classification: "unknown",
      efforts: info.efforts,
    });
  }

  if (has("amp")) {
    choices.push({
      id: "amp:default",
      backend: "amp",
      label: "Amp · configured model",
      local: false,
      canOrchestrate: true,
      available: true,
      classification: "unknown",
      efforts: ["default", "fast"],
    });
  }

  // Merge plain string localModels (ollama) with structured HTTP-discovered models.
  const allLocalModels: DiscoveredLocalModel[] = [];
  const seenLocal = new Set<string>();
  const pushLocal = (entry: DiscoveredLocalModel) => {
    const key = `${entry.source}:${entry.id}`;
    if (seenLocal.has(key)) return;
    seenLocal.add(key);
    allLocalModels.push(entry);
  };
  for (const model of localModels) pushLocal({ id: model, source: "ollama" });
  for (const model of options.discoveredModels ?? []) pushLocal(model);

  if (has("opencode")) {
    choices.push({
      id: "opencode:default",
      backend: "opencode",
      label: "OpenCode · configured model",
      local: false,
      canOrchestrate: true,
      available: true,
      classification: "unknown",
      efforts: OPENCODE_EFFORTS,
    });
    for (const model of allLocalModels.slice(0, MAX_LOCAL_MODELS)) {
      const ref = `${model.source}/${model.id}`;
      const label =
        model.source === "ollama" ? `Local · ${model.id}` : `Local · ${model.id} (${model.source})`;
      choices.push({
        id: `opencode:${ref}`,
        backend: "opencode",
        label: truncateLabel(label),
        model: ref,
        local: true,
        canOrchestrate: true,
        available: true,
        classification: "unknown",
        efforts: OPENCODE_EFFORTS,
      });
    }
  } else {
    // Without OpenCode, local models can still be delegated via Santaro's run_local
    // tool, but cannot act as orchestrators.
    for (const model of allLocalModels.slice(0, MAX_LOCAL_MODELS)) {
      if (model.source === "ollama" && !has("ollama")) continue;
      choices.push({
        id: `${model.source}:${model.id}`,
        backend: "opencode",
        label: truncateLabel(
          model.source === "ollama"
            ? `Local · ${model.id}`
            : `Local · ${model.id} (${model.source})`,
        ),
        model: `${model.source}/${model.id}`,
        local: true,
        canOrchestrate: false,
        available: true,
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

let cached:
  | {
      at: number;
      key: string;
      choices: AgentChoiceData[];
      commands: Record<string, string>;
    }
  | undefined;

function cacheKeyFor(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  localModelVersion: number,
  loginShellPath: string | undefined,
): string {
  return [
    platform,
    env.PATH ?? env.Path ?? "",
    env.PATHEXT ?? "",
    env.HOME ?? "",
    env.USERPROFILE ?? "",
    env.APPDATA ?? "",
    env.LOCALAPPDATA ?? "",
    env.BATON_CLAUDE_BINARY ?? "",
    env.BATON_CODEX_BINARY ?? "",
    env.BATON_CURSOR_BINARY ?? "",
    env.BATON_AMP_BINARY ?? "",
    env.BATON_OPENCODE_BINARY ?? "",
    env.BATON_ANTIGRAVITY_BINARY ?? "",
    env.BATON_MODEL_CLASSIFICATIONS ?? "",
    env.BATON_OLLAMA_BINARY ?? "",
    env.OLLAMA_HOST ?? "",
    env.BATON_LOCAL_MODEL_ENDPOINTS ?? "",
    loginShellPath ?? "",
    String(localModelVersion),
  ].join("\0");
}

/**
 * Refreshes async discovery state (login-shell PATH on macOS/Linux and local
 * model HTTP probes) and returns the updated agent choices.
 */
export async function refreshAgentCatalog(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fs: FsProbe = defaultFsProbe,
): Promise<AgentChoiceData[]> {
  await resolveLoginShellPath(env, platform);
  const located = locateAgentCommands(env, platform, fs);
  await refreshLocalModelsCache(
    env,
    located.commands.ollama ? { ollamaBinary: located.commands.ollama } : {},
  );
  cached = undefined;
  return availableAgentChoices(env, Date.now(), platform, fs);
}

/**
 * Detects installed coding CLIs, desktop apps missing CLIs, and cached local
 * models on this machine without blocking the event loop. Triggers background
 * refreshes for login-shell PATH (macOS/Linux) and local model HTTP probes.
 */
export function availableAgentChoices(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
  platform: NodeJS.Platform = process.platform,
  fs: FsProbe = defaultFsProbe,
): AgentChoiceData[] {
  const isDefaultRuntime =
    env === process.env && platform === process.platform && fs === defaultFsProbe;
  if (isDefaultRuntime && (platform === "darwin" || platform === "linux")) {
    void resolveLoginShellPath(env, platform);
  }
  const preliminaryOllama = env.BATON_OLLAMA_BINARY ?? cached?.commands.ollama;
  const modelsKey = localModelsCacheKey(env, preliminaryOllama);
  const modelsCache = getCachedLocalModels(modelsKey, now);
  const loginShellPath =
    platform === "darwin" || platform === "linux" ? getCachedLoginShellPath() : undefined;
  const key = cacheKeyFor(env, platform, modelsCache.version, loginShellPath);

  if (cached && cached.key === key) {
    // Stale-while-revalidate: a request never waits on the filesystem probe once a
    // matching result exists; an old one is refreshed on the next turn of the loop.
    if (now - cached.at >= 30_000) scheduleRecompute(env, platform, fs);
    if (modelsCache.stale) {
      void refreshLocalModelsCache(
        env,
        cached.commands.ollama ? { ollamaBinary: cached.commands.ollama } : {},
      ).catch(() => {});
    }
    return cached.choices;
  }

  return recompute(env, now, platform, fs, modelsKey, modelsCache, loginShellPath);
}

let recomputeScheduled = false;

function scheduleRecompute(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, fs: FsProbe): void {
  if (recomputeScheduled) return;
  recomputeScheduled = true;
  setImmediate(() => {
    recomputeScheduled = false;
    try {
      if (cached) cached.at = 0;
      cached = undefined;
      availableAgentChoices(env, Date.now(), platform, fs);
    } catch {
      // keep serving nothing stale-critical; the next request recomputes
    }
  });
}

function recompute(
  env: NodeJS.ProcessEnv,
  now: number,
  platform: NodeJS.Platform,
  fs: FsProbe,
  modelsKey: string,
  modelsCache: ReturnType<typeof getCachedLocalModels>,
  loginShellPath: string | undefined,
): AgentChoiceData[] {
  const located = locateAgentCommands(env, platform, fs);
  const exactModelsKey = localModelsCacheKey(env, located.commands.ollama);
  const exactModels =
    exactModelsKey === modelsKey ? modelsCache : getCachedLocalModels(exactModelsKey, now);
  if (exactModels.stale) {
    void refreshLocalModelsCache(
      env,
      located.commands.ollama ? { ollamaBinary: located.commands.ollama } : {},
    ).catch(() => {});
  }

  const choices = buildAgentChoices(Object.keys(located.commands), [], modelClassifications(env), {
    desktopApps: located.desktopApps,
    discoveredModels: exactModels.models,
  });
  cached = {
    at: now,
    key: cacheKeyFor(env, platform, exactModels.version, loginShellPath),
    choices,
    commands: located.commands,
  };
  return choices;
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
    return AgentCatalog.parse({ available: choices, selected, orchestrator });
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

/** Resolved executable path used for process startup after discovery. */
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
      return env.BATON_CODEX_BINARY ?? located.codex ?? "codex";
    case "cursor":
      return env.BATON_CURSOR_BINARY ?? located.agent ?? located["cursor-agent"] ?? "cursor-agent";
    case "amp":
      return env.BATON_AMP_BINARY ?? located.amp ?? "amp";
    case "opencode":
      return env.BATON_OPENCODE_BINARY ?? located.opencode ?? "opencode";
    case "antigravity":
      return env.BATON_ANTIGRAVITY_BINARY ?? located.agy ?? "agy";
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
