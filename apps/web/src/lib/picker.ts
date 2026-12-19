import { z } from "zod";

/** Who asked: the desktop echoes it, so each picker only takes its own answer. */
export const PickPurpose = z.enum(["attach", "vault", "workspace"]);
export type PickPurpose = z.infer<typeof PickPurpose>;

export const PickRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pick-files"), purpose: PickPurpose }),
  z.object({ type: z.literal("pick-folder"), purpose: PickPurpose }),
]);

export type PickRequest = z.infer<typeof PickRequestSchema>;

export const OpenPathRequestSchema = z.object({
  type: z.literal("open-path"),
  path: z.string().min(1),
});

export type OpenPathRequest = z.infer<typeof OpenPathRequestSchema>;

export const DesktopOutgoingMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pick-files"), purpose: PickPurpose }),
  z.object({ type: z.literal("pick-folder"), purpose: PickPurpose }),
  OpenPathRequestSchema,
  z.object({ type: z.literal("opening-ready") }),
  z.object({ type: z.literal("opening-done") }),
]);

export type DesktopOutgoingMessage = z.infer<typeof DesktopOutgoingMessageSchema>;

export const PickedResponseSchema = z.object({
  type: z.literal("picked"),
  kind: z.enum(["files", "folder"]),
  purpose: PickPurpose.default("attach"),
  paths: z.array(z.string().min(1)),
});

export type PickedResponse = z.infer<typeof PickedResponseSchema>;

type WebViewHost = {
  postMessage?: (msg: string) => void;
  addEventListener?: (type: "message", listener: (event: MessageEvent) => void) => void;
  removeEventListener?: (type: "message", listener: (event: MessageEvent) => void) => void;
};

type WebKitMessageHandler = {
  postMessage?: (msg: string) => void;
};

type DesktopWindow = {
  chrome?: { webview?: WebViewHost };
  webkit?: { messageHandlers?: { baton?: WebKitMessageHandler } };
  __batonDesktop?: (message: unknown) => void;
};

type DesktopListener = (raw: unknown) => void;

const macListeners = new Set<DesktopListener>();
let macDispatcher: ((message: unknown) => void) | undefined;

function getWebViewHost(): WebViewHost | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as DesktopWindow;
  const webview = win.chrome?.webview;
  if (!webview || typeof webview.postMessage !== "function") return null;
  return webview;
}

function getWebKitHandler(): WebKitMessageHandler | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as DesktopWindow;
  const baton = win.webkit?.messageHandlers?.baton;
  if (!baton || typeof baton.postMessage !== "function") return null;
  return baton;
}

export function hasDesktopBridge(): boolean {
  return getWebViewHost() !== null || getWebKitHandler() !== null;
}

export function postDesktopMessage(message: DesktopOutgoingMessage): boolean {
  const payload = DesktopOutgoingMessageSchema.parse(message);
  const json = JSON.stringify(payload);
  const webview = getWebViewHost();
  if (webview?.postMessage) {
    webview.postMessage(json);
    return true;
  }
  const webkit = getWebKitHandler();
  if (webkit?.postMessage) {
    webkit.postMessage(json);
    return true;
  }
  return false;
}

export function postPickRequest(
  kind: "files" | "folder",
  purpose: PickPurpose = "attach",
): boolean {
  return postDesktopMessage({
    type: kind === "files" ? "pick-files" : "pick-folder",
    purpose,
  });
}

export function parsePickedMessage(raw: unknown): PickedResponse | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = PickedResponseSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function subscribePicked(
  onPicked: (msg: PickedResponse) => void,
  purpose: PickPurpose = "attach",
): () => void {
  const deliver: DesktopListener = (raw) => {
    const parsed = parsePickedMessage(raw);
    if (parsed && parsed.purpose === purpose) onPicked(parsed);
  };

  const webview = getWebViewHost();
  if (webview?.addEventListener && webview?.removeEventListener) {
    const handler = (event: MessageEvent) => deliver(event.data);
    webview.addEventListener("message", handler);
    return () => webview.removeEventListener?.("message", handler);
  }

  const webkit = getWebKitHandler();
  if (webkit && typeof window !== "undefined") {
    const win = window as unknown as DesktopWindow;
    macListeners.add(deliver);
    if (!macDispatcher) {
      macDispatcher = (message: unknown) => {
        for (const listener of macListeners) listener(message);
      };
      win.__batonDesktop = macDispatcher;
    }
    const handler = (event: MessageEvent) => deliver(event.data);
    window.addEventListener("message", handler);
    return () => {
      macListeners.delete(deliver);
      window.removeEventListener("message", handler);
      if (macListeners.size === 0 && win.__batonDesktop === macDispatcher) {
        delete win.__batonDesktop;
        macDispatcher = undefined;
      }
    };
  }

  return () => {};
}

export function appendAttachedPaths(message: string, paths: string[]): string {
  if (paths.length === 0) return message;
  const list = paths.map((p) => `- ${p}`).join("\n");
  return `${message.trimEnd()}\n\nAttached paths:\n${list}`;
}
