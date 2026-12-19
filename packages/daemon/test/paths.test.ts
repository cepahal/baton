import { describe, expect, it } from "vitest";
import { fileKey, pathsFoldCase, volumeIgnoresCase } from "../src/paths.js";
import { isInside } from "../src/sharing.js";

describe("case folding policy", () => {
  it("folds on Windows, never on Linux, and on macOS only when the volume ignores case", () => {
    expect(pathsFoldCase("win32", "C:\\x", () => false)).toBe(true);
    expect(pathsFoldCase("linux", "/x", () => true)).toBe(false);
    expect(pathsFoldCase("darwin", "/x", () => true)).toBe(true);
    expect(pathsFoldCase("darwin", "/x", () => false)).toBe(false);
  });

  it("keeps distinct paths distinct on a case-sensitive macOS volume", () => {
    expect(fileKey("/Vol/Notes.md", "darwin", () => false)).not.toBe(
      fileKey("/Vol/notes.md", "darwin", () => false),
    );
    expect(fileKey("/Vol/Notes.md", "darwin", () => true)).toBe(
      fileKey("/Vol/notes.md", "darwin", () => true),
    );
  });

  it("makes isInside agree with the same policy", () => {
    expect(isInside("/Vol/Proj", "/vol/proj/a", "darwin", () => true)).toBe(true);
    expect(isInside("/Vol/Proj", "/vol/proj/a", "darwin", () => false)).toBe(false);
    expect(isInside("C:\\Proj", "c:\\proj\\a", "win32")).toBe(true);
  });

  it("detects case sensitivity from inode identity", () => {
    const same = () => ({ dev: 1, ino: 5 });
    const byPath = (path: string) => (path.includes("PROJ") ? undefined : { dev: 1, ino: 5 });
    expect(volumeIgnoresCase("/Vol/proj", same)).toBe(true);
    expect(volumeIgnoresCase("/Vol/proj", byPath)).toBe(false);
  });
});
