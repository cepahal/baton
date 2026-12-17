import { describe, expect, it } from "vitest";
import { insideSubmenuSafePolygon } from "../src/lib/safe-polygon.js";

const panel = { left: 100, top: 0, right: 220, bottom: 120 };
const exit = { x: 0, y: 60 };

describe("submenu pointer grace area", () => {
  it("contains convex combinations from the exit point to each panel corner", () => {
    const corners = [
      { x: panel.left, y: panel.top },
      { x: panel.right, y: panel.top },
      { x: panel.right, y: panel.bottom },
      { x: panel.left, y: panel.bottom },
    ];
    for (const corner of corners) {
      for (let numerator = 0; numerator <= 8; numerator += 1) {
        const t = numerator / 8;
        const point = {
          x: (1 - t) * exit.x + t * corner.x,
          y: (1 - t) * exit.y + t * corner.y,
        };
        // Each segment between polygon vertices is inside this convex safe region.
        expect(insideSubmenuSafePolygon(point, exit, panel)).toBe(true);
      }
    }
  });

  it("starts the close grace period outside the live four-corner bounds", () => {
    expect(insideSubmenuSafePolygon({ x: 40, y: 140 }, exit, panel)).toBe(false);
    expect(insideSubmenuSafePolygon({ x: 260, y: 60 }, exit, panel)).toBe(false);
  });
});
