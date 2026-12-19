import { afterEach, describe, expect, it, vi } from "vitest";
import { findPaths, openOsPath, splitTextWithPaths } from "../src/lib/paths.js";

describe("findPaths", () => {
  it("detects Windows backslash and forward-slash paths", () => {
    const text = "Open C:\\Users\\grant\\baton\\src\\App.tsx or D:/projects/demo/index.ts";
    expect(findPaths(text)).toEqual([
      { path: "C:\\Users\\grant\\baton\\src\\App.tsx", start: 5, end: 37 },
      { path: "D:/projects/demo/index.ts", start: 41, end: 66 },
    ]);
  });

  it("detects POSIX absolute paths with at least two segments", () => {
    const text = "Check /Users/grant/repo/file.ts and /etc/hosts.";
    expect(findPaths(text)).toEqual([
      { path: "/Users/grant/repo/file.ts", start: 6, end: 31 },
      { path: "/etc/hosts", start: 36, end: 46 },
    ]);
  });

  it("ignores URLs and single-segment routes", () => {
    const text = "Visit https://example.com/a/b/c or /health and /blobs/123";
    expect(findPaths(text)).toEqual([{ path: "/blobs/123", start: 47, end: 57 }]);
  });

  it("strips trailing sentence punctuation", () => {
    const text = "Look at C:\\foo\\bar.ts!";
    expect(findPaths(text)).toEqual([{ path: "C:\\foo\\bar.ts", start: 8, end: 21 }]);
  });

  it("splits text into alternating text and path segments", () => {
    const segments = splitTextWithPaths("File: C:\\a\\b.txt (done)");
    expect(segments).toEqual([
      { type: "text", value: "File: " },
      { type: "path", value: "C:\\a\\b.txt" },
      { type: "text", value: " (done)" },
    ]);
  });
});

describe("openOsPath", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses WKWebView bridge when present", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("window", {
      webkit: { messageHandlers: { baton: { postMessage } } },
      location: { hostname: "example.com" },
    });
    expect(await openOsPath("/Users/dev/app/file.ts")).toBe("opened");
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({ type: "open-path", path: "/Users/dev/app/file.ts" }),
    );
  });

  it("uses WebView2 bridge when present", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("window", {
      chrome: { webview: { postMessage } },
      location: { hostname: "example.com" },
    });
    expect(await openOsPath("C:\\repo\\file.ts")).toBe("opened");
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({ type: "open-path", path: "C:\\repo\\file.ts" }),
    );
  });

  it("posts to /local/reveal on loopback when no bridge exists", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } });
    vi.stubGlobal("fetch", fetchMock);
    expect(await openOsPath("/Users/dev/app/src")).toBe("opened");
    expect(fetchMock).toHaveBeenCalledWith("/local/reveal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/Users/dev/app/src" }),
    });
  });

  it("falls back to clipboard when off loopback or reveal fails", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { location: { hostname: "team.example.com" } });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await openOsPath("/Users/dev/app/src")).toBe("copied");
    expect(writeText).toHaveBeenCalledWith("/Users/dev/app/src");

    vi.stubGlobal("window", { location: { hostname: "localhost" } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    expect(await openOsPath("/Users/dev/app/src")).toBe("copied");
    expect(writeText).toHaveBeenCalledTimes(2);
  });
});
