import type { SantaroModels } from "../src/santaro-models.js";

const CLAUDE = {
  haiku: ["low", "medium", "high"],
  sonnet: ["low", "medium", "high", "xhigh"],
  opus: ["low", "medium", "high", "xhigh", "max"],
};

export function listed(
  options: {
    claude?: boolean;
    codex?: string[];
    agy?: boolean;
    ollama?: string[];
    problems?: SantaroModels["problems"];
  } = {},
): SantaroModels {
  return {
    version: 1,
    agents: [
      ...(options.claude
        ? Object.entries(CLAUDE).map(([model, efforts]) => ({
            backend: "claude" as const,
            model,
            label: `Claude Code · ${model}`,
            efforts,
          }))
        : []),
      ...(options.codex ?? []).map((model) => ({
        backend: "codex" as const,
        model,
        label: `Codex · ${model}`,
        efforts: ["low", "medium", "high", "xhigh"],
      })),
      ...(options.agy
        ? [{ backend: "agy" as const, label: "Antigravity · default model", efforts: ["default"] }]
        : []),
      ...(options.ollama ?? []).map((model) => ({
        backend: "ollama" as const,
        model,
        label: `Local · ${model}`,
        efforts: ["default"],
      })),
    ],
    problems: options.problems ?? [],
  };
}
