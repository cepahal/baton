import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import { type BatonEvent, DomainLabel, SantaroUsage } from "@baton/core";
import type { Logger } from "pino";
import { z } from "zod";
import { SantaroFiles } from "./santaro-files.js";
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
    baton_context: z.string().nullable().optional(),
  }),
);
const PAGE = 24;
const DIRECTORY = join(homedir(), ".local", "share", "santaro");
const Context = z.object({
  orchestrator_id: z.uuid().nullish(),
  depends_on: z.array(z.uuid()).max(32).default([]),
  title: z.string().min(1).max(120).nullish(),
  domain: DomainLabel.nullish(),
});

async function runtime(directory: string) {
  try {
    return Runtime.parse(JSON.parse(await readFile(join(directory, "runtime.json"), "utf8")));
  } catch {
    return undefined;
  }
}

function fetchSantaro(runtime: z.infer<typeof Runtime>, path: string, signal?: AbortSignal) {
  return fetch(`http://127.0.0.1:${runtime.port}${path}`, {
    headers: { authorization: `Bearer ${runtime.token}` },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(1200)])
      : AbortSignal.timeout(1200),
    redirect: "error",
  });
}

export async function readSantaroUsage(directory = DIRECTORY): Promise<SantaroUsage | undefined> {
  const endpoint = await runtime(directory);
  if (!endpoint) return undefined;
  try {
    const response = await fetchSantaro(endpoint, "/v1/usage");
    if (response.ok) return SantaroUsage.parse(await response.json());
  } catch {
    // The router can exit between discovery and the read.
  }
}

function subagent(row: Row) {
  let graph: z.infer<typeof Context> | undefined;
  if (row.baton_context) {
    try {
      const parsed = Context.safeParse(JSON.parse(row.baton_context));
      if (parsed.success) graph = parsed.data;
    } catch {
      // An unreadable optional label must not block the live output feed.
    }
  }
  return {
    role: "subagent" as const,
    category: row.category,
    ...(graph?.title ? { title: graph.title } : {}),
    ...(graph?.domain ? { domain: graph.domain } : {}),
    ...(graph?.orchestrator_id
      ? { parentSessionId: `santaro-orchestrator:${graph.orchestrator_id}` }
      : {}),
    ...(graph?.depends_on.length
      ? { dependencies: graph.depends_on.map((id) => `santaro:${id}`) }
      : {}),
  };
}

type Row = z.infer<typeof Feed>[number];

export function watchSantaro(
  sink: EventSink,
  logger: Logger,
  directory = DIRECTORY,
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
  const files = new Map<number, SantaroFiles>();
  const models = new Map<string, NonNullable<Row["model"]>>();
  const event = (row: Row, santaro: ReturnType<typeof subagent>): BatonEvent => {
    if (row.model) models.set(row.task_id, row.model);
    const model = row.model ?? models.get(row.task_id);
    const sessionId = `santaro:${row.task_id}`;
    const isOutput = row.kind === "stdout" || row.kind === "stderr";
    let text: string;
    let writes: string[] = [];
    if (isOutput) {
      const key = `${row.attempt_id}:${row.kind}`;
      const decoder = decoders.get(key) ?? new TextDecoder();
      decoders.set(key, decoder);
      text = decoder.decode(Buffer.from(row.output, "hex"), { stream: true });
      if (row.kind === "stdout" && row.attempt_id !== null) {
        const reader = files.get(row.attempt_id) ?? new SantaroFiles();
        files.set(row.attempt_id, reader);
        writes = reader.read(text);
      }
    } else {
      let tail = "";
      if (row.attempt_id !== null && row.status !== "running") {
        const remainder = decoders.get(`${row.attempt_id}:stdout`)?.decode() ?? "";
        writes = files.get(row.attempt_id)?.read(remainder, true) ?? [];
        files.delete(row.attempt_id);
        const stderrKey = `${row.attempt_id}:stderr`;
        tail = remainder + (decoders.get(stderrKey)?.decode() ?? "");
        decoders.delete(`${row.attempt_id}:stdout`);
        decoders.delete(stderrKey);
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
        santaro,
        santaroKind: row.kind,
        category: row.category,
        ...(model ? { model } : {}),
        ...(writes.length ? { santaroWrites: writes } : {}),
        ...(row.status ? { status: row.status } : {}),
      },
    };
  };

  function eventsFor(row: Row): BatonEvent[] {
    const info = subagent(row);
    const run = event(row, info);
    const parent = info.parentSessionId;
    if (row.kind !== "task" || typeof parent !== "string") return [run];
    const worker = info.title ?? `Task ${row.task_id.slice(0, 8)}`;
    return [
      run,
      {
        ...run,
        id: `${parent}:${row.id}`,
        sessionId: parent,
        agent: "claude-code",
        kind: "system",
        text: `${worker} · ${row.status ?? "delegated"}`,
        meta: {
          santaro: { role: "orchestrator", title: "Orchestrator" },
          santaroKind: "task",
        },
      },
    ];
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
      const query = " WHERE id > ? ORDER BY id LIMIT ?";
      try {
        return sqlite.prepare(`SELECT * FROM baton_feed_v2${query}`).all(cursor, PAGE);
      } catch {
        return sqlite.prepare(`SELECT * FROM baton_feed_v1${query}`).all(cursor, PAGE);
      }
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
      files.clear();
      models.clear();
    }
    const endpoint = await runtime(directory);
    // Cap catch-up work per tick so a busy feeder doesn't monopolize the daemon.
    for (let page = 0; page < 8 && !controller.signal.aborted; page++) {
      let rows: unknown;
      if (endpoint) {
        try {
          const response = await fetchSantaro(
            endpoint,
            `/v1/events?after=${cursor}`,
            controller.signal,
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
      await sink.publish(events.flatMap(eventsFor), { backlog: cursor === 0 });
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
