import { useEffect, useRef, useState } from "react";
import wordmark from "../assets/baton-wordmark.png";
import page from "../opening/tree.html?raw";
import script from "../opening/tree.js?url";

/** The tree draws the wordmark itself, in glyphs, once it reaches its back view. */
function introPage(): string {
  const logo = new URL(wordmark, location.href).href.replace(/"/g, "&quot;");
  return page
    .replace("<html ", `<html data-opening data-logo="${logo}" `)
    .replace("./tree.js", new URL(script, location.href).href);
}

/**
 * The opening animation. It plays through, then holds on the logo (bobbing,
 * petals falling) until `ready`, and calls `close` once it has faded out.
 */
export function Opening({ close, ready = true }: { close(): void; ready?: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [intro] = useState(introPage);
  // Loading is done and the logo has settled: fade to the app.
  const [complete, setComplete] = useState(false);
  useEffect(() => {
    function finished(e: MessageEvent) {
      if (e.source === frame.current?.contentWindow && e.data === "baton:tree-complete")
        setComplete(true);
    }
    window.addEventListener("message", finished);
    return () => window.removeEventListener("message", finished);
  }, []);
  const announce = () => {
    if (ready) frame.current?.contentWindow?.postMessage("baton:loaded", location.origin);
  };
  useEffect(announce, [ready]);
  return (
    <section
      className={`opening${complete ? " complete" : ""}`}
      aria-label="Baton opening animation"
      aria-busy={!ready}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <iframe title="Santaro ASCII tree" ref={frame} srcDoc={intro} onLoad={announce} />
      {ready && (
        <button type="button" onClick={close}>
          Skip intro ↗
        </button>
      )}
    </section>
  );
}
