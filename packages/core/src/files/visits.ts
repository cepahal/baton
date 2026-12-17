import type { BatonEvent, JsonValue } from "../event.js";
import { fileTouches } from "./touches.js";

/** A file a tool call looked at (`read`) or is changing (`change`). */
export type FileVisit = { path: string; kind: "read" | "change" };

const READS = new Set(["Read", "read", "view", "NotebookRead", "ReadFile", "read_file"]);
const SEARCHES = new Set(["Grep", "grep", "Glob", "glob", "LS", "list", "ls"]);
const CHANGES = new Set(["edit", "write", "patch", "multiedit", "apply_patch"]);

/**
 * Files a tool call visits, for the Files map's crawling agents: reads, the folder a search
 * ran in, and everything `fileTouches` sees as a write. Covers Claude Code, Cursor and
 * Codex tool names plus opencode's lowercase ones (`filePath`).
 */
export function fileVisits(event: BatonEvent): FileVisit[] {
  const changes = fileTouches(event).map((t): FileVisit => ({ path: t.path, kind: "change" }));
  if (changes.length > 0 || event.kind !== "tool_call") return changes;
  const name = event.meta?.toolName;
  const input = asRecord(event.meta?.input);
  if (typeof name !== "string" || !input) return [];
  const path =
    field(input, "file_path") ??
    field(input, "filePath") ??
    field(input, "path") ??
    field(input, "notebook_path");
  if (!path) return [];
  if (READS.has(name) || SEARCHES.has(name)) return [{ path, kind: "read" }];
  if (CHANGES.has(name.toLowerCase())) return [{ path, kind: "change" }];
  return [];
}

function asRecord(v: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? v : undefined;
}

function field(record: Record<string, JsonValue>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 && value.length <= 4096 ? value : undefined;
}
