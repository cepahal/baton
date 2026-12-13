import { z } from "zod";

const MAX_LINE = 2 * 1024 * 1024;
const JsonRecord = z.record(z.string(), z.unknown());
const FileInput = z.object({
  file_path: z.string().optional(),
  notebook_path: z.string().optional(),
  TargetFile: z.string().optional(),
});
const Edit = z.object({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: FileInput,
});
const ToolResult = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  is_error: z.boolean().optional(),
});
const CLAUDE_EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const AGY_EDITS = new Set(["write_to_file", "replace_file_content", "multi_replace_file_content"]);

/** Only structured, successful writes become evidence for a shared-file link. */
export class SantaroFiles {
  #partial = "";
  #skip = false;
  readonly #pending = new Map<string, string>();

  read(text: string, final = false): string[] {
    const paths = new Set<string>();
    const lines = text.split("\n");
    const last = lines.pop() ?? "";
    if (final) lines.push(last);
    for (const line of lines) {
      if (!this.#skip && this.#partial.length + line.length <= MAX_LINE) {
        for (const path of this.#parse(this.#partial + line)) {
          if (path.length > 0 && path.length <= 4096 && paths.size < 128) paths.add(path);
        }
      }
      this.#partial = "";
      this.#skip = false;
    }
    if (!final && !this.#skip) {
      this.#skip = this.#partial.length + last.length > MAX_LINE;
      this.#partial = this.#skip ? "" : this.#partial + last;
    }
    return [...paths];
  }

  #parse(line: string): string[] {
    if (!line.trimStart().startsWith("{")) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return [];
    }
    const result = JsonRecord.safeParse(raw);
    if (!result.success) return [];
    const record = result.data;
    if (record.type === "item.completed") {
      const item = z
        .object({
          type: z.literal("file_change"),
          status: z.literal("completed"),
          changes: z.array(z.object({ path: z.string() })),
        })
        .safeParse(record.item);
      if (item.success) return item.data.changes.map((change) => change.path);
    }
    if (record.type === "assistant" || record.type === "user") {
      const blocks = z.object({ content: z.array(z.unknown()) }).safeParse(record.message);
      if (!blocks.success) return [];
      const paths: string[] = [];
      for (const block of blocks.data.content) {
        const edit = Edit.safeParse(block);
        if (edit.success && CLAUDE_EDITS.has(edit.data.name)) {
          const input = edit.data.input;
          const file = input.file_path ?? input.notebook_path;
          if (file && this.#pending.size < 500) this.#pending.set(edit.data.id, file);
        }
        const done = ToolResult.safeParse(block);
        if (!done.success) continue;
        const file = this.#pending.get(done.data.tool_use_id);
        this.#pending.delete(done.data.tool_use_id);
        if (file && !done.data.is_error) paths.push(file);
      }
      return paths;
    }
    if (record.event === "step_update") {
      const step = z
        .object({
          state: z.literal("DONE"),
          tool_name: z.string(),
          tool_info: z.object({ parameters: FileInput, error: z.unknown().optional() }),
        })
        .safeParse(record.step_update);
      if (step.success && AGY_EDITS.has(step.data.tool_name) && !step.data.tool_info.error) {
        const input = step.data.tool_info.parameters;
        const path = input.TargetFile ?? input.file_path;
        if (path) return [path];
      }
    }
    return [];
  }
}
