import { describe, expect, it } from "vitest";
import { noodleMiddle, noodlePath } from "../src/lib/noodle.js";

describe("noodlePath", () => {
  it("leaves the output socket and enters the input socket level", () => {
    expect(noodlePath({ x: 0, y: 0 }, { x: 200, y: 100 })).toBe("M 0 0 C 100 0 100 100 200 100");
  });

  it("keeps a visible handle when the sockets are close, and a bounded one when far", () => {
    expect(noodlePath({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe("M 0 0 C 48 0 -38 0 10 0");
    expect(noodlePath({ x: 0, y: 0 }, { x: 1000, y: 0 })).toBe("M 0 0 C 160 0 840 0 1000 0");
  });

  it("puts the label halfway along", () => {
    expect(noodleMiddle({ x: 0, y: 20 }, { x: 200, y: 120 })).toEqual({ x: 100, y: 70 });
  });
});
