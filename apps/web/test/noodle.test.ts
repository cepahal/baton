import { describe, expect, it } from "vitest";
import { orientLinks } from "../src/lib/flow.js";
import { noodleMiddle, noodlePath } from "../src/lib/noodle.js";

describe("noodlePath left to right", () => {
  const route = (x: number, y: number) => noodlePath({ x: 0, y: 0 }, { x, y }, "left-to-right");

  it("leaves the output socket and enters the input socket level", () => {
    expect(route(200, 100)).toBe("M 0 0 C 100 0 100 100 200 100");
  });

  it("keeps a visible handle when the sockets are close, and grows it with distance", () => {
    expect(route(10, 0)).toBe("M 0 0 C 48 0 -38 0 10 0");
    expect(route(1000, 0)).toBe("M 0 0 C 500 0 500 0 1000 0");
  });

  it("bounds the loop back to a socket behind the output", () => {
    expect(route(-200, 0)).toBe("M 0 0 C 100 0 -300 0 -200 0");
    expect(route(-1000, 0)).toBe("M 0 0 C 160 0 -1160 0 -1000 0");
  });
});

describe("noodlePath top to bottom", () => {
  const route = (x: number, y: number) => noodlePath({ x: 0, y: 0 }, { x, y }, "top-to-bottom");

  it("leaves the bottom socket and enters the top socket vertically", () => {
    expect(route(100, 200)).toBe("M 0 0 C 0 100 100 100 100 200");
  });

  it("sizes its handles from the drop, not the sideways distance", () => {
    expect(route(900, 72)).toBe("M 0 0 C 0 48 900 24 900 72");
    expect(route(0, 1000)).toBe("M 0 0 C 0 500 0 500 0 1000");
  });

  it("bounds the loop back to a socket above the output", () => {
    expect(route(0, -1000)).toBe("M 0 0 C 0 160 0 -1160 0 -1000");
  });
});

describe("noodleMiddle", () => {
  it("puts the label halfway along", () => {
    expect(noodleMiddle({ x: 0, y: 20 }, { x: 200, y: 120 })).toEqual({ x: 100, y: 70 });
  });
});

describe("orientLinks", () => {
  const spots = new Map([
    ["left-low", { x: 0, y: 500 }],
    ["right-high", { x: 500, y: 0 }],
  ]);
  const link = { source: "left-low", target: "right-high", directed: false };
  const turned = { source: "right-high", target: "left-low", directed: false };

  it("runs a two-way link the way the cards flow", () => {
    expect(orientLinks([link], spots, "left-to-right")).toEqual([link]);
    expect(orientLinks([link], spots, "top-to-bottom")).toEqual([turned]);
    expect(orientLinks([turned], spots, "left-to-right")).toEqual([link]);
  });

  it("never turns a link that has a direction of its own", () => {
    const directed = { ...link, directed: true };
    expect(orientLinks([directed], spots, "top-to-bottom")).toEqual([directed]);
  });
});
