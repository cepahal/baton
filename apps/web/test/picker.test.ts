import { describe, expect, it } from "vitest";
import {
  appendAttachedPaths,
  PickedResponseSchema,
  PickRequestSchema,
  parsePickedMessage,
} from "../src/lib/picker.js";

describe("picker schemas", () => {
  it("validates pick-files and pick-folder requests", () => {
    expect(PickRequestSchema.safeParse({ type: "pick-files", purpose: "attach" }).success).toBe(
      true,
    );
    expect(PickRequestSchema.safeParse({ type: "pick-folder", purpose: "vault" }).success).toBe(
      true,
    );
    expect(PickRequestSchema.safeParse({ type: "pick-folder", purpose: "other" }).success).toBe(
      false,
    );
    expect(PickRequestSchema.safeParse({ type: "pick-other" }).success).toBe(false);
  });

  it("validates picked responses for files and folder", () => {
    const files = PickedResponseSchema.safeParse({
      type: "picked",
      kind: "files",
      paths: ["C:\\repo\\a.ts", "C:\\repo\\b.ts"],
    });
    expect(files.success).toBe(true);

    const folder = PickedResponseSchema.safeParse({
      type: "picked",
      kind: "folder",
      paths: ["C:\\repo"],
    });
    expect(folder.success).toBe(true);

    expect(
      PickedResponseSchema.safeParse({
        type: "picked",
        kind: "files",
        paths: [""],
      }).success,
    ).toBe(false);

    expect(
      PickedResponseSchema.safeParse({
        type: "picked",
        kind: "unknown",
        paths: ["a.ts"],
      }).success,
    ).toBe(false);
  });

  it("parses JSON string and object picked messages", () => {
    const raw = JSON.stringify({ type: "picked", kind: "files", paths: ["foo.ts"] });
    // Older desktop builds send no purpose: their answers belong to the attach button.
    expect(parsePickedMessage(raw)).toEqual({
      type: "picked",
      kind: "files",
      purpose: "attach",
      paths: ["foo.ts"],
    });
    expect(
      parsePickedMessage({ type: "picked", kind: "folder", purpose: "vault", paths: ["/tmp"] }),
    ).toEqual({ type: "picked", kind: "folder", purpose: "vault", paths: ["/tmp"] });
    expect(parsePickedMessage("not-json")).toBeNull();
    expect(parsePickedMessage({ type: "open-path", path: "C:\\a" })).toBeNull();
  });

  it("appends attached paths to message", () => {
    expect(appendAttachedPaths("Hello", [])).toBe("Hello");
    expect(appendAttachedPaths("Hello  ", ["a.ts", "b.ts"])).toBe(
      "Hello\n\nAttached paths:\n- a.ts\n- b.ts",
    );
  });
});
