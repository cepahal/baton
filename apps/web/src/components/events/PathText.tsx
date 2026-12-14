import { Children, Fragment, type ReactNode, useState } from "react";
import { openOsPath, splitTextWithPaths } from "../../lib/paths.js";

function PathButton({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      className="path-link"
      title={copied ? "Copied path" : `Open ${path}`}
      onClick={(e) => {
        e.stopPropagation();
        void openOsPath(path).then((result) => {
          if (result === "copied") {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }
        });
      }}
    >
      {path}
    </button>
  );
}

/**
 * Render plain text with detected OS file/folder paths as clickable buttons.
 */
export function PathText({ text }: { text: string }) {
  const segments = splitTextWithPaths(text);
  if (segments.length === 1 && segments[0]?.type === "text") {
    return <>{text}</>;
  }

  // Segments never move, so their character offset is a stable key.
  let offset = 0;
  return (
    <>
      {segments.map((seg) => {
        const key = `${offset}:${seg.type}`;
        offset += seg.value.length;
        return seg.type === "path" ? (
          <PathButton key={key} path={seg.value} />
        ) : (
          <Fragment key={key}>{seg.value}</Fragment>
        );
      })}
    </>
  );
}

/**
 * Replace string children in React elements with PathText so markdown
 * paragraphs, list items, table cells, and inline code get clickable paths.
 */
export function renderChildrenWithPaths(children: ReactNode): ReactNode {
  return Children.map(children, (child) =>
    typeof child === "string" ? <PathText text={child} /> : child,
  );
}
