import type { AgentChoice } from "./orchestrator.js";
import type { DelegationOrder } from "./protocol.js";

export const DEFAULT_DELEGATION_ORDER: [string, string] = ["codex:default", "antigravity:default"];

/** Move an existing worker to the target slot by swapping, or replace that slot. */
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

/** Resolve the configured slots against the installed, selected workers for this run. */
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
