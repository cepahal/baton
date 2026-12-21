import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Opening } from "../src/components/Opening.js";
import tree from "../src/opening/tree.js?raw";

afterEach(() => vi.unstubAllGlobals());

describe("opening", () => {
  it("stays busy without a skip button until Baton has loaded", () => {
    vi.stubGlobal("location", new URL("http://127.0.0.1:7777/?launch"));
    const close = () => {};
    const loading = renderToStaticMarkup(createElement(Opening, { close, ready: false }));
    expect(loading).toContain('aria-busy="true"');
    expect(loading).not.toContain("Skip intro");
    const loaded = renderToStaticMarkup(createElement(Opening, { close, ready: true }));
    expect(loaded).toContain('aria-busy="false"');
    expect(loaded).not.toContain("Skip intro");
    expect(loaded).toContain("data-opening");
  });

  it("holds the logo until the parent says loading is done", () => {
    // The tree only reports complete after `baton:loaded`, and keeps animating until then.
    expect(tree).toContain('e.data === "baton:loaded"');
    expect(tree).toMatch(/!announced && wall >= LOAD\.doneAt \+ SETTLE/);
    expect(tree).not.toContain("LOGO_HOLD");
  });
});
