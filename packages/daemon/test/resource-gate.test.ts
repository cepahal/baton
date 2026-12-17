import { describe, expect, it } from "vitest";
import {
  evaluateResourceApproval,
  materiallyChangedResources,
  needsResourceApproval,
  overResourceThreshold,
  type ResourceSnapshot,
  sampleRollingResources,
} from "../src/resource-gate.js";

const snapshot = (utilizationPercent: number, sampledAt = 1): ResourceSnapshot => ({
  sampledAt,
  metrics: [{ id: "system_memory", label: "System memory", utilizationPercent }],
});

describe("target resource approval gate", () => {
  it("uses the strict greater-than 75 percent boundary", () => {
    expect(overResourceThreshold(snapshot(75))).toEqual([]);
    expect(overResourceThreshold(snapshot(75.01))).toHaveLength(1);
  });

  it("satisfies the threshold invariant for every sample in a deterministic grid", () => {
    const values = [0, 1, 25, 50, 75, 75.0001, 80, 99, 100];
    for (const value of values) {
      const gated = overResourceThreshold(snapshot(value)).length > 0;
      expect(gated).toBe(value > 75);
      if (gated) expect(value).toBeGreaterThan(75);
      else expect(value).toBeLessThanOrEqual(75);
    }
  });

  it("gates unknown and non-open models but permits explicitly open models", () => {
    expect(needsResourceApproval("unknown")).toBe(true);
    expect(needsResourceApproval("non-open")).toBe(true);
    expect(needsResourceApproval("open")).toBe(false);
  });

  it("requires a fresh approval after a material metric change", () => {
    expect(materiallyChangedResources(snapshot(70), snapshot(75))).toBe(false);
    expect(materiallyChangedResources(snapshot(70), snapshot(75.1))).toBe(true);
    expect(materiallyChangedResources(snapshot(70), snapshot(76))).toBe(true);
  });

  it("takes the maximum of three rolling measurements for each metric", async () => {
    let value = 70;
    let sampledAt = 0;
    const result = await sampleRollingResources(
      async () => snapshot(value++, ++sampledAt),
      3,
      250,
      async () => {},
    );
    expect(result.metrics[0]?.utilizationPercent).toBe(72);
    expect(result.sampledAt).toBe(3);
  });

  it("covers denial, expiry, one-time approval, and changed-resource reapproval", () => {
    const baseline = snapshot(80, 100);
    expect(
      evaluateResourceApproval({
        decision: "no",
        expiresAt: 1000,
        now: 200,
        approvedSnapshot: baseline,
        currentSnapshot: baseline,
      }),
    ).toBe("denied");
    expect(
      evaluateResourceApproval({
        decision: "yes",
        expiresAt: 199,
        now: 200,
        approvedSnapshot: baseline,
        currentSnapshot: baseline,
      }),
    ).toBe("expired");
    expect(
      evaluateResourceApproval({
        decision: "yes",
        expiresAt: 1000,
        now: 200,
        approvedSnapshot: baseline,
        currentSnapshot: snapshot(82, 200),
      }),
    ).toBe("start");
    expect(
      evaluateResourceApproval({
        decision: "yes",
        expiresAt: 1000,
        now: 200,
        approvedSnapshot: baseline,
        currentSnapshot: snapshot(86, 200),
      }),
    ).toBe("reapprove");
    expect(
      evaluateResourceApproval({
        decision: "yes",
        expiresAt: 1000,
        now: 200,
        approvedSnapshot: baseline,
        currentSnapshot: snapshot(70, 200),
      }),
    ).toBe("reapprove");
  });
});
