import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const SCRIPT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const HASH_AT_LINE_START = new Set([".gitignore", ".gitattributes", ".dockerignore", "Dockerfile"]);

function scriptComments(path, text) {
  const tsx = path.endsWith(".tsx") || path.endsWith(".jsx");
  const source = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    tsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found = new Map();
  const literal = [];
  const add = (ranges) => {
    for (const range of ranges ?? []) found.set(range.pos, range.end);
  };
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
      return;
    const children = node.getChildren(source);
    if (ts.isJsxText(node)) {
      literal.push([node.pos, node.end]);
      return;
    }
    if (children.length === 0) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node))
        literal.push([node.getStart(source), node.end]);
      add(ts.getLeadingCommentRanges(text, node.pos));
      add(ts.getTrailingCommentRanges(text, node.end));
      return;
    }
    if (ts.isJsxExpression(node) && !node.expression) {
      const inner = text.slice(node.getStart(source) + 1, node.end - 1).trim();
      if (inner.startsWith("/")) {
        found.set(node.getStart(source), node.end);
        literal.push([node.getStart(source) + 1, node.end]);
        return;
      }
    }
    for (const child of children) visit(child);
  };
  visit(source);
  return [...found]
    .filter(([start]) => !literal.some(([from, to]) => start >= from && start < to))
    .map(([start, end]) => ({ start, end }));
}

function lexedComments(text, { line = [], block = [], quotes = [], wordStart }) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    const quote = quotes.find((q) => text.startsWith(q.open, i));
    if (quote) {
      let j = i + quote.open.length;
      while (j < text.length && !text.startsWith(quote.close, j)) {
        j += quote.escape && text[j] === quote.escape ? 2 : 1;
      }
      i = j + quote.close.length;
      continue;
    }
    const pair = block.find(([open]) => text.startsWith(open, i));
    if (pair) {
      const at = text.indexOf(pair[1], i + pair[0].length);
      const end = at < 0 ? text.length : at + pair[1].length;
      found.push({ start: i, end });
      i = end;
      continue;
    }
    const opener = line.find((open) => text.startsWith(open, i));
    if (opener && (!wordStart || i === 0 || wordStart.test(text[i - 1]))) {
      const at = text.indexOf("\n", i);
      const end = at < 0 ? text.length : text[at - 1] === "\r" ? at - 1 : at;
      found.push({ start: i, end });
      i = end;
      continue;
    }
    i += 1;
  }
  return found;
}

const C_LIKE = {
  line: ["//"],
  block: [["/*", "*/"]],
  quotes: [
    { open: '@"', close: '"' },
    { open: '"""', close: '"""' },
    { open: '"', close: '"', escape: "\\" },
    { open: "'", close: "'", escape: "\\" },
  ],
};
const CSS = {
  block: [["/*", "*/"]],
  quotes: [
    { open: '"', close: '"', escape: "\\" },
    { open: "'", close: "'", escape: "\\" },
  ],
};
const POWERSHELL = {
  line: ["#"],
  block: [["<#", "#>"]],
  wordStart: /[\s;({|&]/,
  quotes: [
    { open: "@'", close: "\n'@" },
    { open: '@"', close: '\n"@' },
    { open: "'", close: "'" },
    { open: '"', close: '"', escape: "`" },
  ],
};
const SHELL = {
  line: ["#"],
  wordStart: /[\s;(|&]/,
  quotes: [
    { open: "'", close: "'" },
    { open: '"', close: '"', escape: "\\" },
  ],
};
const JSON_WITH_COMMENTS = {
  line: ["//"],
  block: [["/*", "*/"]],
  quotes: [{ open: '"', close: '"', escape: "\\" }],
};
const BY_EXTENSION = {
  ".json": JSON_WITH_COMMENTS,
  ".jsonc": JSON_WITH_COMMENTS,
  ".css": CSS,
  ".cs": C_LIKE,
  ".swift": C_LIKE,
  ".ps1": POWERSHELL,
  ".sh": SHELL,
  ".yml": SHELL,
  ".yaml": SHELL,
  ".toml": SHELL,
};

function markupComments(text) {
  const found = [];
  for (const match of text.matchAll(/<!--[\s\S]*?-->/g))
    found.push({ start: match.index, end: match.index + match[0].length });
  for (const match of text.matchAll(/<(script|style)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
    const offset = match.index + match[0].indexOf(">") + 1;
    const inner =
      match[1] === "style" ? lexedComments(match[2], CSS) : scriptComments("inline.ts", match[2]);
    for (const c of inner) found.push({ start: c.start + offset, end: c.end + offset });
  }
  return found;
}

export function findComments(path, text) {
  const extension = extname(path);
  const name = basename(path);
  let found = [];
  if (SCRIPT.has(extension)) found = scriptComments(path, text);
  else if (extension === ".html" || extension === ".plist") found = markupComments(text);
  else if (HASH_AT_LINE_START.has(name)) {
    found = [...text.matchAll(/^[ \t]*#[^\r\n]*/gm)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
  } else if (BY_EXTENSION[extension]) found = lexedComments(text, BY_EXTENSION[extension]);
  return found
    .filter(({ start }) => !(start === 0 && text.startsWith("#!")))
    .filter(({ start, end }) => !/^(#requires\b|# syntax=)/i.test(text.slice(start, end).trim()))
    .sort((a, b) => a.start - b.start);
}

export function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((path) => path && !path.endsWith("pnpm-lock.yaml"));
}

export function commentsIn(root) {
  const found = [];
  for (const path of trackedFiles(root)) {
    let text;
    try {
      text = readFileSync(join(root, path), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const { start, end } of findComments(path, text)) {
      const line = text.slice(0, start).split("\n").length;
      found.push({ path, line, text: text.slice(start, end) });
    }
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = commentsIn(process.cwd());
  for (const { path, line } of found) console.error(`${path}:${line}: comments are not allowed`);
  if (found.length > 0) {
    console.error(`${found.length} comment(s) found.`);
    process.exitCode = 1;
  }
}
