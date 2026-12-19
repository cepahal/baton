import { OpenPathRequestSchema, postDesktopMessage } from "./picker.js";

export interface PathMatch {
  path: string;
  start: number;
  end: number;
}

// Windows drive-letter paths (backslash or forward-slash) or POSIX absolute paths (at least 2 segments).
// Preceded by start of string, whitespace, or common enclosing punctuation.
const PATH_RE =
  /(^|[\s"'`([{<])((?:[A-Za-z]:[\\/][^\s"'`<>|*?()[\]{},;]+)|(?:\/(?:[A-Za-z0-9._@-]+\/)+[A-Za-z0-9._@-]+))/g;

const TRAILING_PUNCT_RE = /[.:!?]+$/;

/**
 * Find Windows (e.g. `C:\foo\bar`, `C:/foo/bar`) and POSIX (e.g. `/Users/a/b`)
 * absolute file/folder paths in arbitrary text.
 */
export function findPaths(text: string): PathMatch[] {
  const matches: PathMatch[] = [];
  for (const m of text.matchAll(PATH_RE)) {
    const prefix = m[1] ?? "";
    const raw = m[2];
    if (!raw) continue;

    // Strip trailing sentence punctuation (e.g. "See C:\foo\bar.ts.")
    const cleaned = raw.replace(TRAILING_PUNCT_RE, "");
    if (!cleaned) continue;

    const start = m.index + prefix.length;
    const end = start + cleaned.length;
    matches.push({ path: cleaned, start, end });
  }

  return matches;
}

export type TextSegment = { type: "text"; value: string } | { type: "path"; value: string };

/**
 * Split text into alternating plain-text and detected-path segments.
 */
export function splitTextWithPaths(text: string): TextSegment[] {
  const matches = findPaths(text);
  if (matches.length === 0) return [{ type: "text", value: text }];

  const segments: TextSegment[] = [];
  let cursor = 0;

  for (const match of matches) {
    if (match.start > cursor) {
      segments.push({ type: "text", value: text.slice(cursor, match.start) });
    }
    segments.push({ type: "path", value: match.path });
    cursor = match.end;
  }

  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }

  return segments;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function isLoopbackPage(): boolean {
  return typeof window !== "undefined" && LOOPBACK_HOSTS.has(window.location.hostname);
}

/**
 * Open a file/folder path in the OS via the desktop bridge (WebView2 or WKWebView),
 * fall back to `POST /local/reveal` when on loopback, or copy it to the clipboard.
 */
export async function openOsPath(rawPath: string): Promise<"opened" | "copied" | "failed"> {
  const parsed = OpenPathRequestSchema.safeParse({ type: "open-path", path: rawPath });
  if (!parsed.success) return "failed";

  if (postDesktopMessage(parsed.data)) {
    return "opened";
  }

  if (isLoopbackPage() && typeof fetch === "function") {
    try {
      const response = await fetch("/local/reveal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: parsed.data.path }),
      });
      if (response.ok) return "opened";
    } catch {
      // Fall through to clipboard copy.
    }
  }

  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(parsed.data.path);
      return "copied";
    } catch {
      return "failed";
    }
  }

  return "failed";
}
