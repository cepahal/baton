import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { trackedFiles } from "./comments.mjs";

const root = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const version = /BATON_VERSION = "([^"]+)"/.exec(read("packages/core/src/version.ts"))?.[1];

describe("the Baton version", () => {
  it("is the one the Mac app reports", () => {
    expect(read("desktop/mac/Info.plist")).toMatch(
      new RegExp(`CFBundleShortVersionString</key>\\s*<string>${version}</string>`),
    );
  });

  it("is never typed out again in source", () => {
    const repeated = trackedFiles(root)
      .filter((path) => /^(apps|packages)\/[^/]+\/src\/.+\.tsx?$/.test(path))
      .filter((path) => path !== "packages/core/src/version.ts")
      .filter((path) => read(path).includes(`"${version}"`));
    expect(repeated).toEqual([]);
  });
});
