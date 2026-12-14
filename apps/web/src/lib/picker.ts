import { z } from "zod";

/** Who asked: the desktop echoes it, so each picker only takes its own answer. */
export const PickPurpose = z.enum(["attach", "vault"]);
export type PickPurpose = z.infer<typeof PickPurpose>;

export const PickRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pick-files"), purpose: PickPurpose }),
  z.object({ type: z.literal("pick-folder"), purpose: PickPurpose }),
]);

export type PickRequest = z.infer<typeof PickRequestSchema>;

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

function getWebViewHost(): WebViewHost | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { chrome?: { webview?: WebViewHost } };
  const webview = win.chrome?.webview;
  if (!webview || typeof webview.postMessage !== "function") return null;
  return webview;
}

export function hasDesktopBridge(): boolean {
  return getWebViewHost() !== null;
}

export function postPickRequest(
  kind: "files" | "folder",
  purpose: PickPurpose = "attach",
): boolean {
  const host = getWebViewHost();
  if (!host?.postMessage) return false;
  const payload = PickRequestSchema.parse({
    type: kind === "files" ? "pick-files" : "pick-folder",
    purpose,
  });
  host.postMessage(JSON.stringify(payload));
  return true;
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
  const host = getWebViewHost();
  if (!host?.addEventListener || !host?.removeEventListener) return () => {};

  const handler = (event: MessageEvent) => {
    const parsed = parsePickedMessage(event.data);
    if (parsed && parsed.purpose === purpose) onPicked(parsed);
  };

  host.addEventListener("message", handler);
  return () => host.removeEventListener?.("message", handler);
}

export function appendAttachedPaths(message: string, paths: string[]): string {
  if (paths.length === 0) return message;
  const list = paths.map((p) => `- ${p}`).join("\n");
  return `${message.trimEnd()}\n\nAttached paths:\n${list}`;
}
