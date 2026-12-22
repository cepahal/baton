import { createCodexParser } from "../codex/parser.js";
import { type CursorParserOptions, createCursorParser } from "../cursor/parser.js";
import { AGENT_IDS, type AgentId, type BatonEvent } from "../event.js";
import {
  createTranscriptParser,
  type ParseResult,
  type ParserOptions,
  type ParseWarning,
} from "../transcript/parser.js";

export type SourceKind = "jsonl-tail" | "rollout-tail";

export type AdapterOptions = ParserOptions &
  Pick<CursorParserOptions, "sessionId" | "projectPath" | "parentSessionId" | "fallbackTimestamp">;

export interface AgentAdapter {
  readonly id: AgentId;
  readonly source: SourceKind;
  defaultRoots(): string[];
  detect(path: string): boolean;
  parse(record: string): BatonEvent[];
}

const basename = (path: string): string => path.split(/[\\/]/).pop() ?? path;

const CODEX_ROLLOUT_RE = /^rollout-.+\.jsonl(?:\.zst)?$/i;

const isCodexRollout = (path: string): boolean => CODEX_ROLLOUT_RE.test(basename(path));
const isClaudeTranscript = (path: string): boolean =>
  /\.jsonl$/i.test(path) && !isCodexRollout(path) && !isCursorTranscript(path);
const isCursorTranscript = (path: string): boolean =>
  /(?:^|[\\/])agent-transcripts(?:[\\/].*)?\.jsonl$/i.test(path);

export type AgentInfo = Omit<AgentAdapter, "parse">;

const AGENTS: Record<AgentId, AgentInfo> = {
  "claude-code": {
    id: "claude-code",
    source: "jsonl-tail",
    defaultRoots: () => ["~/.claude/projects"],
    detect: isClaudeTranscript,
  },
  codex: {
    id: "codex",
    source: "rollout-tail",
    defaultRoots: () => ["~/.codex/sessions"],
    detect: isCodexRollout,
  },
  agy: {
    id: "agy",
    source: "jsonl-tail",
    defaultRoots: () => [],
    detect: () => false,
  },
  local: {
    id: "local",
    source: "jsonl-tail",
    defaultRoots: () => [],
    detect: () => false,
  },
  cursor: {
    id: "cursor",
    source: "jsonl-tail",
    defaultRoots: () => ["~/.cursor/projects"],
    detect: isCursorTranscript,
  },
};

export const AGENT_REGISTRY: readonly AgentInfo[] = AGENT_IDS.map((id) => AGENTS[id]).filter(
  (agent) => agent.defaultRoots().length > 0,
);

export function createAdapter(id: AgentId, options: AdapterOptions = {}): AgentAdapter {
  const parser =
    id === "codex"
      ? createCodexParser(options)
      : id === "cursor"
        ? createCursorParser(options)
        : createTranscriptParser(options);
  return { ...AGENTS[id], parse: (record) => parser.parseLine(record) };
}

export function detectAgent(path: string): AgentId | undefined {
  if (AGENTS.cursor.detect(path)) return "cursor";
  if (AGENTS.codex.detect(path)) return "codex";
  if (AGENTS["claude-code"].detect(path)) return "claude-code";
  return undefined;
}

export function parseSession(
  id: AgentId,
  text: string,
  options: Pick<ParserOptions, "debug"> = {},
): ParseResult {
  const warnings: ParseWarning[] = [];
  const adapter = createAdapter(id, { ...options, onWarning: (w) => warnings.push(w) });
  const events: BatonEvent[] = [];
  for (const line of text.split(/\r?\n/)) events.push(...adapter.parse(line));
  return { events, warnings };
}

const CODEX_RECORD_TYPES = new Set([
  "session_meta",
  "turn_context",
  "event_msg",
  "response_item",
  "compacted",
]);

export function sniffAgent(text: string): AgentId | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
    const role: unknown = Reflect.get(record, "role");
    const message: unknown = Reflect.get(record, "message");
    const content =
      typeof message === "object" && message !== null ? Reflect.get(message, "content") : undefined;
    if (
      (role === "user" || role === "assistant") &&
      (typeof content === "string" || Array.isArray(content))
    )
      return "cursor";
    const type: unknown = Reflect.get(record, "type");
    if (typeof type !== "string") continue;
    const payload: unknown = Reflect.get(record, "payload");
    const envelope = typeof payload === "object" && payload !== null;
    return envelope && CODEX_RECORD_TYPES.has(type) ? "codex" : "claude-code";
  }
  return undefined;
}
