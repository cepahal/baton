import type { AgentChoiceData } from "@baton/core";

export type ProviderId = "claude" | "openai" | "other" | "local";

type Choice = Pick<AgentChoiceData, "backend"> & { local?: boolean };

export interface ProviderGroup<T extends Choice> {
  id: ProviderId;
  label: string;
  choices: T[];
}

const ORDER: { id: ProviderId; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "openai", label: "OpenAI" },
  { id: "other", label: "Other Providers" },
  { id: "local", label: "Local Models" },
];

function providerOf(choice: Choice): ProviderId {
  if (choice.local || choice.backend === "ollama") return "local";
  if (choice.backend === "claude-code") return "claude";
  if (choice.backend === "codex") return "openai";
  return "other";
}

export function groupByProvider<T extends Choice>(choices: T[]): ProviderGroup<T>[] {
  return ORDER.flatMap(({ id, label }) => {
    const list = choices.filter((choice) => providerOf(choice) === id);
    return list.length > 0 ? [{ id, label, choices: list }] : [];
  });
}
