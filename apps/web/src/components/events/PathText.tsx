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

export function PathText({ text }: { text: string }) {
  const segments = splitTextWithPaths(text);
  if (segments.length === 1 && segments[0]?.type === "text") {
    return <>{text}</>;
  }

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

export function renderChildrenWithPaths(children: ReactNode): ReactNode {
  return Children.map(children, (child) =>
    typeof child === "string" ? <PathText text={child} /> : child,
  );
}
