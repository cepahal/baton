import type { AgentChoice } from "./orchestrator.js";
import type { DelegationOrder } from "./protocol.js";

export const DEFAULT_DELEGATION_ORDER: DelegationOrder = ["codex:default", "antigravity:default"];

/** Move an existing worker to the target slot by swapping, or replace that slot. */
export function assignDelegationSlot(
  order: DelegationOrder,
  slot: 0 | 1,
  id: string,
): DelegationOrder {
  if (order[slot] === id) return order;
  if (order.includes(id)) return [order[1], order[0]];
  return slot === 0 ? [id, order[1]] : [order[0], id];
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
