import { describe, expect, it } from "vitest";
import { readLayout, writeLayout } from "../src/lib/saved-layout.js";

const spot = { x: 1, y: 2 };

describe("saved layout", () => {
  it("starts top to bottom with nothing placed", () => {
    for (const text of [null, undefined, "not json"]) {
      const layout = readLayout(text);
      expect(layout.flow).toBe("top-to-bottom");
      expect(layout.arrangements["top-to-bottom"].positions).toEqual({});
      expect(layout.arrangements["left-to-right"].positions).toEqual({});
    }
  });

  it("remembers the direction and both arrangements across reloads", () => {
    const layout = readLayout(null);
    layout.flow = "left-to-right";
    layout.arrangements["top-to-bottom"] = {
      positions: { "session:a": spot },
      pinned: new Set(["session:a"]),
    };
    layout.arrangements["left-to-right"] = {
      positions: { "session:a": { x: 9, y: 9 }, "session:b": spot },
      pinned: new Set(["session:b"]),
    };
    expect(readLayout(writeLayout(layout))).toEqual(layout);
  });

  it("keeps cards placed by hand and re-lays the rest of an older arrangement", () => {
    const older = JSON.stringify({
      positions: { "session:hand": spot, "session:auto": spot },
      pinned: ["session:hand"],
      hidden: ["gone"],
    });
    const layout = readLayout(older);
    expect(layout.arrangements["top-to-bottom"].positions).toEqual({ "session:hand": spot });
    expect(layout.hidden).toEqual(["gone"]);
  });

  it("treats every card as placed by hand when an older arrangement does not say", () => {
    const layout = readLayout(JSON.stringify({ positions: { "session:a": spot } }));
    expect(layout.arrangements["top-to-bottom"]).toEqual({
      positions: { "session:a": spot },
      pinned: new Set(["session:a"]),
    });
  });

  it("does not throw away the arrangement over an unknown direction", () => {
    const layout = readLayout(
      JSON.stringify({ version: 2, flow: "sideways", positions: { "session:a": spot } }),
    );
    expect(layout.flow).toBe("top-to-bottom");
    expect(layout.arrangements["top-to-bottom"].positions).toEqual({ "session:a": spot });
  });
});
