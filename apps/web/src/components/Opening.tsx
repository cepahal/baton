import { useEffect, useRef, useState } from "react";
import page from "../../../../demo/santaro-tree/index.html?raw";
import script from "../../../../demo/santaro-tree/tree.js?url";
import wordmark from "../assets/baton-wordmark.png";

/** The tree draws the wordmark itself, in glyphs, once it reaches its back view. */
function introPage(): string {
  const logo = new URL(wordmark, location.href).href.replace(/"/g, "&quot;");
  return page
    .replace("<html ", `<html data-opening data-logo="${logo}" `)
    .replace("./tree.js", script);
}

export function Opening({ close }: { close(): void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [intro] = useState(introPage);
  // The tree has reached its back view and the logo is glitching in: hold, then fade to the app.
  const [complete, setComplete] = useState(false);
  useEffect(() => {
    function finished(e: MessageEvent) {
      if (e.source === frame.current?.contentWindow && e.data === "baton:tree-complete")
        setComplete(true);
    }
    window.addEventListener("message", finished);
    return () => window.removeEventListener("message", finished);
  }, []);
  return (
    <section
      className={`opening${complete ? " complete" : ""}`}
      aria-label="Baton opening animation"
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <iframe title="Santaro ASCII tree" ref={frame} srcDoc={intro} />
      <button type="button" onClick={close}>
        Skip intro ↗
      </button>
    </section>
  );
}
