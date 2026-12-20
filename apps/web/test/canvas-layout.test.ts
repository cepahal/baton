import { describe, expect, it } from "vitest";
import { resolveOverlap } from "../src/lib/canvas-layout.js";

const size = { w: 100, h: 50 };

describe("resolveOverlap", () => {
  it("leaves a free position alone", () => {
    expect(resolveOverlap({ x: 0, y: 0 }, [{ x: 500, y: 500 }], size, 10)).toEqual({ x: 0, y: 0 });
  });
  it("nudges to the nearest free spot", () => {
    expect(resolveOverlap({ x: 0, y: 0 }, [{ x: 0, y: 0 }], size, 10)).toEqual({ x: 0, y: 60 });
  });
  it("never overlaps any other card", () => {
    const others = [
      { x: 0, y: 0 },
      { x: 110, y: 0 },
      { x: 0, y: 60 },
    ];
    const p = resolveOverlap({ x: 5, y: 5 }, others, size, 10);
    for (const o of others) {
      const apart = Math.abs(p.x - o.x) >= 110 || Math.abs(p.y - o.y) >= 60;
      expect(apart).toBe(true);
    }
  });
});
