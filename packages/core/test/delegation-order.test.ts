import { describe, expect, it } from "vitest";
import {
  assignDelegationSlot,
  DEFAULT_DELEGATION_ORDER,
  delegationWorkers,
} from "../src/delegation-order.js";
import { AgentChoice } from "../src/orchestrator.js";
import { DelegationOrder } from "../src/protocol.js";

describe("delegation order", () => {
  const [codex, agy] = DEFAULT_DELEGATION_ORDER;

  it("replaces only the requested slot with a new model", () => {
    expect(assignDelegationSlot(DEFAULT_DELEGATION_ORDER, 1, "claude-code:haiku")).toEqual([
      codex,
      "claude-code:haiku",
    ]);
  });

  it("swaps existing models and keeps the order when the model stays in its slot", () => {
    expect(assignDelegationSlot(DEFAULT_DELEGATION_ORDER, 0, agy)).toEqual([agy, codex]);
    expect(assignDelegationSlot(DEFAULT_DELEGATION_ORDER, 1, codex)).toEqual([agy, codex]);
    expect(assignDelegationSlot(DEFAULT_DELEGATION_ORDER, 0, codex)).toBe(DEFAULT_DELEGATION_ORDER);
  });

  it("accepts a nonempty list of distinct agent IDs", () => {
    expect(DelegationOrder.safeParse([codex, agy]).success).toBe(true);
    expect(DelegationOrder.safeParse([codex, codex]).success).toBe(false);
    expect(DelegationOrder.safeParse([codex, agy, "local"]).success).toBe(true);
    expect(DelegationOrder.safeParse([]).success).toBe(false);
    expect(assignDelegationSlot([codex, agy, "local"], 2, codex)).toEqual(["local", agy, codex]);
    expect(DelegationOrder.safeParse([codex, ""]).success).toBe(false);
  });

  it("resolves workers in slot order and skips unavailable, unselected and current agents", () => {
    const first = AgentChoice.parse({
      id: codex,
      backend: "codex",
      label: "Codex",
      efforts: ["low"],
    });
    const second = AgentChoice.parse({
      id: agy,
      backend: "antigravity",
      label: "agy",
      efforts: ["low"],
    });
    expect(delegationWorkers([agy, codex], [first, second])).toEqual([second, first]);
    expect(delegationWorkers([agy, codex], [first])).toEqual([first]);
    expect(delegationWorkers([agy, codex], [first, { ...second, available: false }])).toEqual([
      first,
    ]);
    expect(delegationWorkers([agy, codex], [first, second], codex)).toEqual([second]);
  });
});
