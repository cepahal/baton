import { z } from "zod";

export const OrchestratorBackend = z.enum([
  "claude-code",
  "codex",
  "cursor",
  "amp",
  "opencode",
  "antigravity",
  "ollama",
]);
export type OrchestratorBackend = z.infer<typeof OrchestratorBackend>;
export const ModelClassification = z.enum(["open", "non-open", "unknown"]);
export type ModelClassification = z.infer<typeof ModelClassification>;

export const AgentChoice = z.object({
  id: z.string().min(1).max(256),
  backend: OrchestratorBackend,
  label: z.string().min(1).max(128),
  model: z.string().max(256).optional(),
  local: z.boolean().default(false),
  canOrchestrate: z.boolean().default(true),
  classification: ModelClassification.default("unknown"),
  efforts: z.array(z.string().min(1).max(32)).min(1).max(8),
  available: z.boolean().default(true),
  installHint: z.string().max(256).optional(),
});
export type AgentChoice = z.infer<typeof AgentChoice>;

export const AgentCatalog = z.object({
  available: z.array(AgentChoice),
  selected: z.array(z.string().min(1).max(256)),
  orchestrator: z.string().min(1).max(256).nullable(),
  error: z.string().optional(),
});
export type AgentCatalog = z.infer<typeof AgentCatalog>;

export const AgentSelectionUpdate = z.object({
  selected: z.array(z.string().min(1).max(256)).max(64),
  orchestrator: z.string().min(1).max(256).nullable().optional(),
});
