import { memo } from "react";
import ReactMarkdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { renderChildrenWithPaths } from "./PathText.js";

const plugins = [remarkGfm];

const SAME_ORIGIN_BLOB = /^\/blobs\/[0-9a-f]{64}(?:\?[^#]*)?$/;

export function safeUrl(url: string, key: string): string | null {
  const safe = defaultUrlTransform(url);
  if (key === "src") return SAME_ORIGIN_BLOB.test(safe) ? safe : null;
  return safe === "" ? null : safe;
}

const components: Components = {
  a: ({ href, children }) =>
    href ? (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ src, alt }) =>
    typeof src === "string" && src !== "" ? (
      <img src={src} alt={alt ?? ""} loading="lazy" />
    ) : (
      <span className="md-img-blocked" title="Images from other sites aren't shown">
        [image{alt ? `: ${alt}` : ""}]
      </span>
    ),
  p: ({ children }) => <p>{renderChildrenWithPaths(children)}</p>,
  li: ({ children }) => <li>{renderChildrenWithPaths(children)}</li>,
  td: ({ children }) => <td>{renderChildrenWithPaths(children)}</td>,
  th: ({ children }) => <th>{renderChildrenWithPaths(children)}</th>,
  blockquote: ({ children }) => <blockquote>{renderChildrenWithPaths(children)}</blockquote>,
  code: ({ children, className }) => (
    <code className={className}>{renderChildrenWithPaths(children)}</code>
  ),
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={plugins} urlTransform={safeUrl} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
