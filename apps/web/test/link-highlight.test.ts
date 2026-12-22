import { describe, expect, it } from "vitest";
import { lightUp } from "../src/lib/link-highlight.js";

const line = (source: string, target: string, directed = true) => ({
  id: `${source}>${target}`,
  source,
  target,
  className: "link",
  zIndex: 1,
  data: { directed },
});

describe("lightUp", () => {
  const lines = [
    line("parent", "worker"),
    line("worker", "child"),
    line("worker", "checker"),
    line("parent", "sibling"),
    line("other", "worker"),
    line("child", "grandchild"),
    line("worker", "peer", false),
  ];
  const marked = (hovered: string) =>
    Object.fromEntries(
      lightUp(lines, hovered).flatMap((next) =>
        "highlight" in next.data ? [[next.id, next.data.highlight]] : [],
      ),
    );

  it("marks the hovered line, and the lines leaving the card it points to", () => {
    expect(marked("parent>worker")).toEqual({
      "parent>worker": "path",
      "worker>child": "linked",
      "worker>checker": "linked",
    });
  });

  it("marks only the hovered line when it points nowhere", () => {
    expect(marked("worker>peer")).toEqual({ "worker>peer": "path" });
  });

  it("raises the hovered line above the onward ones", () => {
    const [over, onward, , apart] = lightUp(lines, "parent>worker");
    expect(over?.zIndex).toBeGreaterThan(onward?.zIndex ?? 0);
    expect(onward?.zIndex).toBeGreaterThan(apart?.zIndex ?? 0);
  });

  it("changes nothing when no line is hovered", () => {
    expect(lightUp(lines, undefined)).toBe(lines);
  });
});
