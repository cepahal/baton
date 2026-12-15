import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { Opening } from "./components/Opening.js";
import "./styles.css";

/**
 * The desktop shell's loading page. The shell shows it at once, starts the
 * daemon, and posts `baton:loaded` (or `baton:error`) through WebView2; this
 * page tells the shell when the opening has faded so it can show the app.
 */

type Host = {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
};
const ShellMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("baton:loaded") }),
  z.object({ type: z.literal("baton:error"), message: z.string() }),
]);

function shell(): Host | undefined {
  const chrome: unknown = Reflect.get(window, "chrome");
  const view: unknown =
    chrome && typeof chrome === "object" ? Reflect.get(chrome, "webview") : undefined;
  return view && typeof view === "object" && "postMessage" in view ? (view as Host) : undefined;
}

function Loader() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const host = shell();
    if (!host) {
      setReady(true);
      return;
    }
    host.addEventListener("message", (e) => {
      let data: unknown = e.data;
      if (typeof data === "string") {
        try {
          data = JSON.parse(data);
        } catch {
          return;
        }
      }
      const message = ShellMessage.safeParse(data);
      if (!message.success) return;
      if (message.data.type === "baton:loaded") setReady(true);
      else setError(message.data.message);
    });
    host.postMessage(JSON.stringify({ type: "opening-ready" }));
  }, []);
  if (error)
    return (
      <main className="opening-error" role="alert">
        <h1>Baton could not open</h1>
        <p>{error}</p>
      </main>
    );
  return (
    <Opening
      ready={ready}
      close={() => shell()?.postMessage(JSON.stringify({ type: "opening-done" }))}
    />
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("#root element missing from opening.html");
createRoot(root).render(
  <StrictMode>
    <Loader />
  </StrictMode>,
);
