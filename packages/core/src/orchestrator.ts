import { z } from "zod";

/** Coding agents Baton can run as an orchestrator or make available for delegation. */
export const OrchestratorBackend = z.enum([
  "claude-code",
  "codex",
  "cursor",
  "amp",
  "opencode",
  "antigravity",
]);
export type OrchestratorBackend = z.infer<typeof OrchestratorBackend>;
export const ModelClassification = z.enum(["open", "non-open", "unknown"]);
export type ModelClassification = z.infer<typeof ModelClassification>;

export const AgentChoice = z.object({
  /** Stable preference key; model variants have separate keys. */
  id: z.string().min(1).max(256),
  backend: OrchestratorBackend,
  label: z.string().min(1).max(128),
  /** Omitted when the selected CLI's configured default model should be used. */
  model: z.string().max(256).optional(),
  local: z.boolean().default(false),
  /** Some installed agents can be delegated to but cannot run with an injected router. */
  canOrchestrate: z.boolean().default(true),
  /** Unknown defaults to the target-side resource approval gate. */
  classification: ModelClassification.default("unknown"),
  efforts: z.array(z.string().min(1).max(32)).min(1).max(8),
  /** False when a desktop app is installed without a usable CLI. */
  available: z.boolean().default(true),
  /** Guidance shown in the UI when the agent CLI is missing. */
  installHint: z.string().max(256).optional(),
});
export type AgentChoice = z.infer<typeof AgentChoice>;

export const AgentCatalog = z.object({
  available: z.array(AgentChoice),
  selected: z.array(z.string().min(1).max(256)),
  /** The MCP host chat is the orchestrator, so this may be null in the embedded app. */
  orchestrator: z.string().min(1).max(256).nullable(),
});
export type AgentCatalog = z.infer<typeof AgentCatalog>;

export const AgentSelectionUpdate = z.object({
  selected: z.array(z.string().min(1).max(256)).max(64),
  orchestrator: z.string().min(1).max(256).nullable().optional(),
});
