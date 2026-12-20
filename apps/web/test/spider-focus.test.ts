import { describe, expect, it } from "vitest";
import { nextSpider } from "../src/components/files/spider-focus.js";

const spiders = [
  { id: "c", x: 100, y: 0 },
  { id: "a", x: 0, y: 0 },
  { id: "b", x: 50, y: 50 },
];

describe("nextSpider", () => {
  it("picks the spider nearest the view centre first", () => {
    expect(nextSpider(spiders, { x: 90, y: 5 }, undefined)?.id).toBe("c");
  });
  it("cycles through every spider in order, wrapping", () => {
    expect(nextSpider(spiders, { x: 0, y: 0 }, "a")?.id).toBe("b");
    expect(nextSpider(spiders, { x: 0, y: 0 }, "b")?.id).toBe("c");
    expect(nextSpider(spiders, { x: 0, y: 0 }, "c")?.id).toBe("a");
  });
  it("walks backwards on Shift+Tab", () => {
    expect(nextSpider(spiders, { x: 0, y: 0 }, "a", true)?.id).toBe("c");
  });
  it("falls back to the nearest when the followed spider left", () => {
    expect(nextSpider(spiders, { x: 49, y: 49 }, "gone")?.id).toBe("b");
  });
  it("has nothing to centre with no spiders", () => {
    expect(nextSpider([], { x: 0, y: 0 }, undefined)).toBeUndefined();
  });
});
