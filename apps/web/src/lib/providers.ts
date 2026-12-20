import type { AgentChoiceData } from "@baton/core";

export type ProviderId = "openai" | "anthropic" | "ollama" | "cursor" | "external";

export interface ProviderGroup {
  id: ProviderId;
  label: string;
  choices: AgentChoiceData[];
}

const ORDER: { id: ProviderId; label: string }[] = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "ollama", label: "Ollama" },
  { id: "cursor", label: "X (Cursor)" },
  { id: "external", label: "External" },
];

function providerOf(choice: AgentChoiceData): ProviderId {
  if (
    choice.local === true ||
    (choice.backend as string) === "ollama" ||
    (choice.backend as string) === "local"
  ) {
    return "ollama";
  }
  if (choice.backend === "codex") return "openai";
  if (choice.backend === "claude-code") return "anthropic";
  if (choice.backend === "cursor") return "cursor";
  return "external";
}

/** Group agent choices by provider, in fixed order, omitting empty providers. */
export function groupByProvider(choices: AgentChoiceData[]): ProviderGroup[] {
  const buckets = new Map<ProviderId, AgentChoiceData[]>();
  for (const choice of choices) {
    const id = providerOf(choice);
    const list = buckets.get(id) ?? [];
    list.push(choice);
    buckets.set(id, list);
  }
  return ORDER.flatMap(({ id, label }) => {
    const list = buckets.get(id);
    return list && list.length > 0 ? [{ id, label, choices: list }] : [];
  });
}
