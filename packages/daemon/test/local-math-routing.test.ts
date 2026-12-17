import { describe, expect, it } from "vitest";

/** Exact coefficient map for a sum of exponentials c·e^(λx). */
type ExponentialPolynomial = Map<number, bigint>;

function add(left: ExponentialPolynomial, right: ExponentialPolynomial): ExponentialPolynomial {
  const sum = new Map(left);
  for (const [power, coefficient] of right) {
    const value = (sum.get(power) ?? 0n) + coefficient;
    if (value === 0n) sum.delete(power);
    else sum.set(power, value);
  }
  return sum;
}

function scale(value: ExponentialPolynomial, factor: bigint): ExponentialPolynomial {
  return new Map([...value].map(([power, coefficient]) => [power, coefficient * factor]));
}

function differentiate(value: ExponentialPolynomial): ExponentialPolynomial {
  return new Map([...value].map(([power, coefficient]) => [power, coefficient * BigInt(power)]));
}

describe("deterministic local-model math probes", () => {
  it("proves y=e^-x-e^-2x solves y' + 2y = e^-x with y(0)=0", () => {
    const proposed: ExponentialPolynomial = new Map([
      [-1, 1n],
      [-2, -1n],
    ]);
    const leftHandSide = add(differentiate(proposed), scale(proposed, 2n));
    const rightHandSide: ExponentialPolynomial = new Map([[-1, 1n]]);

    // Comparing exact exponential coefficients proves the identity for all x.
    expect([...leftHandSide].sort(([a], [b]) => a - b)).toEqual(
      [...rightHandSide].sort(([a], [b]) => a - b),
    );
    // The initial condition is also exact: y(0)=1-1=0.
    expect([...proposed.values()].reduce((sum, coefficient) => sum + coefficient, 0n)).toBe(0n);
  });

  it("checks a large product exactly with arbitrary-precision arithmetic", () => {
    expect(999_999_937n * 1_000_000_009n).toBe(999_999_945_999_999_433n);
  });
});
