import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendAttachedPaths,
  DesktopOutgoingMessageSchema,
  hasDesktopBridge,
  PickedResponseSchema,
  PickRequestSchema,
  parsePickedMessage,
  postPickRequest,
  subscribePicked,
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

  it("validates shared desktop outgoing message types", () => {
    expect(
      DesktopOutgoingMessageSchema.safeParse({ type: "open-path", path: "/a/b" }).success,
    ).toBe(true);
    expect(DesktopOutgoingMessageSchema.safeParse({ type: "opening-ready" }).success).toBe(true);
    expect(DesktopOutgoingMessageSchema.safeParse({ type: "opening-done" }).success).toBe(true);
  });
});

describe("macOS WKWebView bridge", () => {
  const originalWindow = globalThis.window;
  afterEach(() => {
    vi.stubGlobal("window", originalWindow);
  });

  it("posts via webkit messageHandlers.baton and delivers __batonDesktop and MessageEvent to multiple subscribers", () => {
    const postMessage = vi.fn();
    const listeners = new Set<(event: MessageEvent) => void>();
    const fakeWindow = {
      webkit: { messageHandlers: { baton: { postMessage } } },
      addEventListener: (_type: string, listener: (event: MessageEvent) => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => {
        listeners.delete(listener);
      },
    } as unknown as Window & { __batonDesktop?: (message: unknown) => void };
    vi.stubGlobal("window", fakeWindow);

    expect(hasDesktopBridge()).toBe(true);
    expect(postPickRequest("files", "attach")).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({ type: "pick-files", purpose: "attach" }),
    );

    const attach = vi.fn();
    const vault = vi.fn();
    const unsubAttach = subscribePicked(attach, "attach");
    const unsubVault = subscribePicked(vault, "vault");

    fakeWindow.__batonDesktop?.({
      type: "picked",
      kind: "files",
      purpose: "attach",
      paths: ["/Users/dev/a.ts"],
    });
    expect(attach).toHaveBeenCalledTimes(1);
    expect(vault).not.toHaveBeenCalled();

    const event = {
      data: JSON.stringify({
        type: "picked",
        kind: "folder",
        purpose: "vault",
        paths: ["/Users/dev/vault"],
      }),
    } as MessageEvent;
    for (const listener of listeners) listener(event);
    expect(vault).toHaveBeenCalledTimes(1);

    unsubAttach();
    unsubVault();
    expect(fakeWindow.__batonDesktop).toBeUndefined();
    expect(listeners.size).toBe(0);
  });
});
