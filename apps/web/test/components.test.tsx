import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/components/events/Markdown.js";
import { StatusDot } from "../src/components/StatusDot.js";
import type { ConnectionState } from "../src/lib/connection.js";

describe("Markdown", () => {
  it("shows HTML-like text as text instead of dropping or rendering it", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, { text: "returns Promise<void>, wrap it in a <div>" }),
    );
    expect(html).toContain("Promise&lt;void&gt;");
    expect(html).toContain("&lt;div&gt;");
    expect(html).not.toContain("<div>");
  });
});

describe("StatusDot", () => {
  const render = (state: ConnectionState, teamError?: string) =>
    renderToStaticMarkup(
      createElement(StatusDot, {
        connection: state,
        now: 0,
        onRetry: () => {},
        teamError,
        local: false,
      }),
    );

  it("is green when connected and red with the cause when not", () => {
    const ok = render({ status: "open", attempt: 0, gaps: 0 });
    expect(ok).toContain("is-ok");
    const down = render({ status: "reconnecting", attempt: 1, gaps: 0, retryAt: 2000 });
    expect(down).toContain("is-bad");
    expect(down).toContain("Daemon: reconnecting in 2s");
    const team = render({ status: "open", attempt: 0, gaps: 0 }, "hub offline");
    expect(team).toContain("Team hub: hub offline");
  });
});
