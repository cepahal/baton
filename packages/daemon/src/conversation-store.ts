import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BatonEvent } from "@baton/core";
import { z } from "zod";

const Conversation = z.object({
  id: z.uuid(),
  title: z.string(),
  agent: z
    .enum(["claude-code", "codex", "cursor", "amp", "opencode", "antigravity", "ollama"])
    .default("claude-code"),
  model: z.string().default("sonnet"),
  effort: z.string().default("medium"),
  selectedAgents: z.array(z.string()).default([]),
  externalSessionId: z.string().optional(),
  cliSession: z.uuid().optional(),
  handoff: z.string().optional(),
  reread: z.boolean().optional(),
  state: z.enum(["running", "ready", "waiting", "failed"]),
  resumed: z.boolean(),
  cwd: z.string(),
  orchestratorOnly: z.boolean().optional(),
  promptSession: z.boolean().optional(),
  project: z
    .object({
      directory: z.string(),
      files: z.string().optional(),
      reads: z.string().optional(),
      test: z.string().optional(),
    })
    .optional(),
});
export type Run = z.infer<typeof Conversation>;
const Saved = z.object({ version: z.literal(1), run: Conversation, events: z.array(BatonEvent) });

export class ConversationStore {
  readonly records = new Map<string, z.infer<typeof Saved>>();
  constructor(readonly directory?: string) {
    if (!directory) return;
    mkdirSync(directory, { recursive: true });
    for (const file of readdirSync(directory)) {
      if (!file.endsWith(".json")) continue;
      const saved = Saved.parse(JSON.parse(readFileSync(join(directory, file), "utf8")));
      if (file !== `${saved.run.id}.json`) throw new Error("Invalid conversation filename.");
      if (saved.run.state === "running") saved.run.state = "failed";
      this.records.set(saved.run.id, saved);
    }
  }
  record(run: Run, event: BatonEvent) {
    const previous = this.records.get(run.id);
    const saved = {
      version: 1 as const,
      run: { ...run },
      events: [...(previous?.events ?? []), event],
    };
    if (this.directory) {
      const file = join(this.directory, `${run.id}.json`);
      const temp = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flush: true });
      renameSync(temp, file);
    }
    this.records.set(run.id, saved);
  }
  list() {
    return [...this.records.values()].map(
      ({ run: { id, title, agent, model, effort, state, handoff } }) => ({
        id,
        title,
        agent,
        model,
        effort,
        state,
        ...(handoff ? { handoff } : {}),
      }),
    );
  }
}
