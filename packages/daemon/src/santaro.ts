import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import type { BatonEvent } from "@baton/core";
import type { Logger } from "pino";
import { z } from "zod";
import type { EventSink } from "./sink.js";

type ReadDatabase = {
  prepare(query: string): { all(...params: number[]): unknown };
  close(): void;
};
const sqliteModule = "node:sqlite";

const Runtime = z.object({
  version: z.literal(1),
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
const Feed = z.array(
  z.object({
    id: z.number().int().positive(),
    task_id: z.uuid(),
    attempt_id: z.number().int().nullable(),
    kind: z.enum(["task", "attempt", "stdout", "stderr"]),
    model: z.enum(["codex", "agy", "claude"]).nullable(),
    status: z.string().nullable(),
    reason: z.string().nullable(),
    exit_code: z.number().int().nullable(),
    output: z.string(),
    at: z.number().int(),
    category: z.string(),
    working_dir: z.string().nullable(),
  }),
);
const PAGE = 24;
type Row = z.infer<typeof Feed>[number];

export function watchSantaro(
  sink: EventSink,
  logger: Logger,
  directory = join(homedir(), ".local", "share", "santaro"),
): () => Promise<void> {
  const controller = new AbortController();
  const file = join(directory, "state.db");
  let sqlite: ReadDatabase | undefined;
  let sqliteUnsupported = false;
  let cursor = 0;
  let databaseIdentity = "";
  let timer: ReturnType<typeof setTimeout>;
  let active: Promise<void>;
  const decoders = new Map<string, TextDecoder>();
  const models = new Map<string, NonNullable<Row["model"]>>();
  const event = (row: Row): BatonEvent => {
    if (row.model) models.set(row.task_id, row.model);
    const model = row.model ?? models.get(row.task_id);
    const sessionId = `santaro:${row.task_id}`;
    const isOutput = row.kind === "stdout" || row.kind === "stderr";
    let text: string;
    if (isOutput) {
      const key = `${row.attempt_id}:${row.kind}`;
      const decoder = decoders.get(key) ?? new TextDecoder();
      decoders.set(key, decoder);
      text = decoder.decode(Buffer.from(row.output, "hex"), { stream: true });
    } else {
      let tail = "";
      if (row.attempt_id !== null && row.status !== "running") {
        for (const stream of ["stdout", "stderr"]) {
          const key = `${row.attempt_id}:${stream}`;
          tail += decoders.get(key)?.decode() ?? "";
          decoders.delete(key);
        }
      }
      text = [
        tail,
        [row.kind === "attempt" ? row.model : "Santaro", row.status].join(" "),
        row.exit_code === null ? "" : `Exit code ${row.exit_code}`,
        row.reason ?? "",
      ]
        .filter(Boolean)
        .join("\n");
      if (row.kind === "task" && row.status !== "running") models.delete(row.task_id);
    }
    return {
      id: `${sessionId}:${row.id}`,
      sessionId,
      agent: model === "claude" ? "claude-code" : (model ?? "codex"),
      projectPath: row.working_dir ?? "",
      ts: new Date(row.at * 1000).toISOString(),
      seq: row.id,
      kind: row.kind === "stdout" ? "reply" : "system",
      text,
      meta: {
        santaroKind: row.kind,
        category: row.category,
        ...(model ? { model } : {}),
        ...(row.status ? { status: row.status } : {}),
      },
    };
  };

  async function runtime(): Promise<z.infer<typeof Runtime> | undefined> {
    try {
      return Runtime.parse(JSON.parse(await readFile(join(directory, "runtime.json"), "utf8")));
    } catch {
      return undefined;
    }
  }

  async function fallback(): Promise<unknown> {
    if (sqliteUnsupported) return [];
    try {
      if (!sqlite) {
        const api = (await import(sqliteModule).catch(() => undefined)) as
          | { DatabaseSync: new (path: string, options: { readOnly: boolean }) => ReadDatabase }
          | undefined;
        if (!api) {
          sqliteUnsupported = true;
          logger.debug("Santaro SQLite fallback requires Node with node:sqlite");
          return [];
        }
        sqlite = new api.DatabaseSync(file, { readOnly: true });
      }
      return sqlite
        .prepare("SELECT * FROM baton_feed_v1 WHERE id > ? ORDER BY id LIMIT ?")
        .all(cursor, PAGE);
    } catch {
      sqlite?.close();
      sqlite = undefined;
      return [];
    }
  }

  async function poll(): Promise<void> {
    const info = await stat(file).catch(() => undefined);
    if (!info) return;
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    if (identity !== databaseIdentity) {
      sqlite?.close();
      sqlite = undefined;
      databaseIdentity = identity;
      cursor = 0;
      decoders.clear();
      models.clear();
    }
    const endpoint = await runtime();
    // Cap catch-up work per tick so a busy feeder doesn't monopolize the daemon.
    for (let page = 0; page < 8 && !controller.signal.aborted; page++) {
      let rows: unknown;
      if (endpoint) {
        try {
          const response = await fetch(
            `http://127.0.0.1:${endpoint.port}/v1/events?after=${cursor}`,
            {
              headers: { authorization: `Bearer ${endpoint.token}` },
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1200)]),
              redirect: "error",
            },
          );
          if (response.ok) rows = await response.json();
        } catch {
          // Stale discovery after a crash is expected. Read the WAL database directly.
        }
      }
      if (controller.signal.aborted) return;
      const parsed = Feed.safeParse(rows);
      const events = parsed.success ? parsed.data : Feed.parse(await fallback());
      if (events.length === 0) break;
      await sink.publish(events.map(event), { backlog: cursor === 0 });
      cursor = events[events.length - 1]?.id ?? cursor;
      if (events.length < PAGE) break;
    }
  }

  const run = () => {
    active = poll()
      .catch((err: unknown) => {
        logger.debug(
          { message: err instanceof Error ? err.message : String(err) },
          "Santaro feed unavailable",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) timer = setTimeout(run, 1000);
      });
  };
  run();
  return async () => {
    controller.abort();
    clearTimeout(timer);
    await active;
    sqlite?.close();
  };
}
