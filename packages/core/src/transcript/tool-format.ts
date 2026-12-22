import type { JsonValue } from "../event.js";
import type { ToolResultContent } from "./records.js";
import { cutChars } from "./truncate.js";

export const ONE_LINE_MAX = 120;

export function oneLine(s: string, max = ONE_LINE_MAX): string {
  return cutChars(s.replace(/\s+/g, " ").trim(), max);
}

export type ToolCallInfo = { name: string; input: Record<string, JsonValue> };

const str = (v: JsonValue | undefined): string | undefined =>
  typeof v === "string" ? v : undefined;

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;

const nonEmptyLines = (text: string): string[] =>
  text.split(/\r?\n/).filter((l) => l.trim() !== "");

export function displayPath(path: string, cwd?: string): string {
  if (!cwd) return path;
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const p = norm(path);
  const c = norm(cwd);
  const fold = /^[a-z]:\//i.test(c) ? (s: string) => s.toLowerCase() : (s: string) => s;
  return fold(p).startsWith(`${fold(c)}/`) ? p.slice(c.length + 1) : path;
}

function shortArgs(name: string, input: Record<string, JsonValue>, cwd?: string): string {
  switch (name) {
    case "Bash":
    case "PowerShell":
    case "Shell":
      return str(input.command)?.split("\n")[0] ?? "";
    case "Read":
    case "Write":
    case "Edit":
    case "NotebookEdit": {
      const path = str(input.file_path) ?? str(input.path) ?? str(input.notebook_path);
      return path ? displayPath(path, cwd) : "";
    }
    case "StrReplace":
    case "Delete": {
      const path = str(input.path) ?? str(input.file_path);
      return path ? displayPath(path, cwd) : "";
    }
    case "Grep":
    case "Glob": {
      const pattern = str(input.pattern) ?? "";
      const path = str(input.path);
      return path ? `${pattern} in ${displayPath(path, cwd)}` : pattern;
    }
    case "WebFetch":
      return str(input.url) ?? "";
    case "WebSearch":
      return str(input.query) ?? "";
    case "Agent":
    case "Task":
      return str(input.description) ?? "";
    default:
      return Object.keys(input).length === 0 ? "" : JSON.stringify(input);
  }
}

export function summarizeToolCall(
  name: string,
  input: Record<string, JsonValue>,
  cwd?: string,
): string {
  return oneLine(`${name} ${shortArgs(name, input, cwd)}`);
}

export function isOneLiner(text: string): boolean {
  const t = text.trim();
  return !t.includes("\n") && [...t].length <= ONE_LINE_MAX;
}

export function summarizeText(text: string): string {
  const lines = nonEmptyLines(text);
  const [first] = lines;
  if (first === undefined) return "";
  const suffix = lines.length > 1 ? ` (+${lines.length - 1} lines)` : "";
  return `${oneLine(first, ONE_LINE_MAX - suffix.length)}${suffix}`;
}

export type ToolResultSummary = {
  summary: string;
  full: string;
  lines: number;
  nonText: number;
};

export type ToolResultContext = {
  call?: ToolCallInfo | undefined;
  isError?: boolean | undefined;
  cwd?: string | undefined;
};

const EXIT_CODE_RE = /^(?:Error: )?Exit code (-?\d+)\s*$/;
const TOOL_ERROR_TAG_RE = /<\/?tool_use_error>/g;
const NUMBERED_LINE_RE = /^\s*\d+\t/;

function shellOutcome(name: string, text: string, isError: boolean): string {
  const lines = nonEmptyLines(text);
  const code = EXIT_CODE_RE.exec(lines[0] ?? "")?.[1];
  const body = code === undefined ? lines.length : lines.length - 1;
  const status = code !== undefined ? `exit ${code}` : isError ? "error" : "exit 0";
  return `${name} → ${status}, ${body === 0 ? "no output" : plural(body, "line")}`;
}

function resultLine(text: string, nonText: number, ctx: ToolResultContext): string {
  const recap = summarizeText(text.replace(TOOL_ERROR_TAG_RE, ""));
  const attachments = nonText > 0 ? plural(nonText, "attachment") : "";
  const { call } = ctx;
  if (!call) return recap || attachments || "(no output)";

  const { name, input } = call;
  if (name === "Bash" || name === "PowerShell") {
    return shellOutcome(name, text, ctx.isError ?? false);
  }
  if (name === "Shell") return shellOutcome(name, text, ctx.isError ?? false);

  const args = shortArgs(name, input, ctx.cwd);
  const head = args ? `${name} ${args}` : name;
  if (ctx.isError) return `${head} → error: ${recap || "(no message)"}`;

  switch (name) {
    case "Read": {
      if (text.trim() === "" && attachments) return `${head} (${attachments})`;
      const numbered = text.split(/\r?\n/).filter((l) => NUMBERED_LINE_RE.test(l)).length;
      return `${head} (${plural(numbered || nonEmptyLines(text).length, "line")})`;
    }
    case "Write": {
      const content = str(input.content) ?? str(input.contents);
      if (content === undefined) return `${head} → ok`;
      return `${head} (${plural(content.split(/\r?\n/).length, "line")})`;
    }
    case "Edit":
    case "StrReplace":
    case "NotebookEdit":
      return `${head} → ok`;
    case "Grep":
    case "Glob": {
      const n = nonEmptyLines(text).length;
      const none = n === 0 || /^No (?:files|matches) found/.test(text.trim());
      return `${head} → ${none ? "no matches" : plural(n, "line")}`;
    }
    default:
      return `${head} → ${recap || attachments || "no output"}`;
  }
}

export function summarizeToolResult(
  content: ToolResultContent | undefined,
  ctx: ToolResultContext = {},
): ToolResultSummary {
  const parts = content === undefined ? [] : typeof content === "string" ? [content] : content;
  const texts: string[] = [];
  let nonText = 0;
  for (const p of parts) {
    if (typeof p === "string") texts.push(p);
    else if (p.type === "text" && p.text !== undefined) texts.push(p.text);
    else nonText++;
  }

  const full = texts.join("\n");
  const lines = full === "" ? 0 : full.split(/\r?\n/).length;
  return { summary: oneLine(resultLine(full, nonText, ctx)), full, lines, nonText };
}
