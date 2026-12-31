import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveSharedPath,
  sharedWorkspaceId,
  verifySharedWorkspace,
} from "../src/shared-workspace.js";

describe("shared workspace checks", () => {
  it("verifies write, rename, and read-back in the configured root", () => {
    const root = mkdtempSync(join(tmpdir(), "baton-share-"));
    expect(verifySharedWorkspace(root).root).toBe(realpathSync(root));
    expect(resolveSharedPath(root, "src/change.ts")).toBe(
      join(realpathSync(root), "src", "change.ts"),
    );
    expect(sharedWorkspaceId(root, "project-alpha")).toBe("project-alpha");
  });

  it("rejects traversal, absolute paths, and symlinks outside the root", () => {
    const root = mkdtempSync(join(tmpdir(), "baton-share-root-"));
    const outside = mkdtempSync(join(tmpdir(), "baton-share-outside-"));
    mkdirSync(join(root, "src"));
    expect(() => resolveSharedPath(root, "../outside/file.ts")).toThrow("escapes");
    expect(() => resolveSharedPath(root, outside)).toThrow("relative");
    try {
      symlinkSync(outside, join(root, "external"), "junction");
      expect(() => resolveSharedPath(root, "external/file.ts")).toThrow("symlink escapes");
    } catch (error) {
      if (!(error instanceof Error) || !/privilege|permission|access/i.test(error.message))
        throw error;
    }
  });
});
