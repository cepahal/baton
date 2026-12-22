import { describe, expect, it } from "vitest";
import { findComments } from "./comments.mjs";

const found = (path, text) =>
  findComments(path, text).map(({ start, end }) => text.slice(start, end));

describe("findComments", () => {
  it.each([
    ["a.ts", "const a = 1; // one\n/* two */\n", ["// one", "/* two */"]],
    ["a.tsx", "const a = <p>{/* one */}</p>;\n", ["{/* one */}"]],
    ["a.json", '{ "a": "//" } // one\n', ["// one"]],
    ["a.css", "a { content: '/*'; } /* one */\n", ["/* one */"]],
    ["a.ps1", "$a = '#' # one\n<# two #>\n", ["# one", "<# two #>"]],
    ["a.yml", "a: b#c # one\n", ["# one"]],
    ["a.html", "<p></p><!-- one -->\n", ["<!-- one -->"]],
    ["Dockerfile", "# one\nRUN echo '#'\n", ["# one"]],
  ])("finds the comments in %s", (path, text, expected) => {
    expect(found(path, text)).toEqual(expected);
  });

  it.each([
    ["a.ts", 'const url = "http://x"; const glob = `a/**/b`;\n'],
    ["a.sh", "#!/bin/sh\necho \u0024{#name}\n"],
    ["a.ps1", "#Requires -Version 5.1\n"],
    ["Dockerfile", "# syntax=docker/dockerfile:1\n"],
  ])("leaves %s alone", (path, text) => {
    expect(found(path, text)).toEqual([]);
  });
});
