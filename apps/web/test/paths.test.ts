import { describe, expect, it } from "vitest";
import { findPaths, splitTextWithPaths } from "../src/lib/paths.js";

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
