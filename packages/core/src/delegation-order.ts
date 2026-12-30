import { DEFAULT_CODEX_ID } from "./default-models.js";
import type { AgentChoice } from "./orchestrator.js";
import type { DelegationOrder } from "./protocol.js";

export const DEFAULT_DELEGATION_ORDER: [string, string] = [DEFAULT_CODEX_ID, "antigravity:default"];

export function assignDelegationSlot(
  order: DelegationOrder,
  slot: number,
  id: string,
): DelegationOrder {
  if (order[slot] === id) return order;
  const next = [...order];
  const other = order.indexOf(id);
  if (other >= 0) next[other] = order[slot]!;
  next[slot] = id;
  return next;
}

export function delegationWorkers(
  order: DelegationOrder,
  choices: AgentChoice[],
  orchestratorId?: string,
): AgentChoice[] {
  return order.flatMap((id) => {
    const choice = choices.find((choice) => choice.id === id && choice.available);
    return choice && id !== orchestratorId ? [choice] : [];
  });
}
