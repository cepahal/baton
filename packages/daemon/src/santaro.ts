import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import {
  type BatonEvent,
  createSantaroStreamParser,
  DomainLabel,
  type Draft,
  SantaroModel,
  type SantaroStreamParser,
  SantaroUsage,
  systemDraft,
} from "@baton/core";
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
    kind: z.enum(["task", "attempt", "stdout", "stderr", "prompt"]),
    model: SantaroModel.nullable(),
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
/** Santaro's state directory: its default, or SANTARO_STATE_DIR for a router run with an explicit `state_dir`. */
const DIRECTORY = (() => {
  const override = z.string().min(1).safeParse(process.env.SANTARO_STATE_DIR);
  return override.success ? override.data : join(homedir(), ".local", "share", "santaro");
})();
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
  if (endpoint) {
    try {
      const response = await fetchSantaro(endpoint, "/v1/usage");
      if (response.ok) return SantaroUsage.parse(await response.json());
    } catch {
      // The router can exit between discovery and the read.
    }
  }
  return offlineUsage(directory);
}

const WEEK = 7 * 24 * 3600;

/**
 * Token history straight from Santaro's database while the router is not
 * running. Limits need the router's quota rules, so they are left out.
 */
async function offlineUsage(directory: string): Promise<SantaroUsage | undefined> {
  const api = (await import(sqliteModule).catch(() => undefined)) as
    | { DatabaseSync: new (path: string, options: { readOnly: boolean }) => ReadDatabase }
    | undefined;
  if (!api) return undefined;
  let db: ReadDatabase | undefined;
  try {
    db = new api.DatabaseSync(join(directory, "state.db"), { readOnly: true });
    const since = Math.floor(Date.now() / 1000) - WEEK;
    const history = db
      .prepare(
        `SELECT a.model AS model, u.at - u.at % 3600 AS at, sum(u.tokens) AS tokens
         FROM baton_attempt_tokens u JOIN attempts a ON a.id = u.attempt_id
         WHERE u.at >= ? GROUP BY a.model, 2 ORDER BY 2`,
      )
      .all(since);
    const sessions = db
      .prepare(
        `SELECT t.id AS task_id, a.model AS model, sum(u.tokens) AS tokens, max(u.at) AS at,
                t.category AS category, t.status AS status,
                json_extract(t.baton_context, '$.title') AS title
         FROM baton_attempt_tokens u JOIN attempts a ON a.id = u.attempt_id
         JOIN tasks t ON t.id = a.task_id
         WHERE u.at >= ? GROUP BY t.id, a.model ORDER BY 4 DESC LIMIT 60`,
      )
      .all(since);
    const parsed = SantaroUsage.safeParse({ enabled: false, models: [], history, sessions });
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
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
  /** Line-buffered stream parsers, one per attempt. */
  const streams = new Map<number, { parser: SantaroStreamParser; partial: string }>();
  const agentOf = (model: Row["model"] | undefined): BatonEvent["agent"] =>
    model === "claude" ? "claude-code" : model === "local" ? "local" : (model ?? "codex");

  function streamDrafts(row: Row, text: string, final: boolean): Draft[] {
    if (row.attempt_id === null) return [];
    const model = row.model ?? models.get(row.task_id);
    if (!model) return [];
    let stream = streams.get(row.attempt_id);
    if (!stream) {
      stream = {
        parser: createSantaroStreamParser(model, { cwd: row.working_dir ?? undefined }),
        partial: "",
      };
      streams.set(row.attempt_id, stream);
    }
    const lines = (stream.partial + text).split("\n");
    stream.partial = final ? "" : (lines.pop() ?? "");
    // A runaway line without a newline must not grow without bound.
    if (stream.partial.length > 2 * 1024 * 1024) stream.partial = "";
    const drafts = lines.flatMap((line) => stream.parser.parseLine(line.replace(/\r$/, "")));
    if (final) {
      drafts.push(...stream.parser.flush());
      streams.delete(row.attempt_id);
    }
    return drafts;
  }

  const event = (row: Row, santaro: ReturnType<typeof subagent>): BatonEvent[] => {
    if (row.model) models.set(row.task_id, row.model);
    const model = row.model ?? models.get(row.task_id);
    const sessionId = `santaro:${row.task_id}`;
    let writes: string[] = [];
    let drafts: Draft[] = [];
    if (row.kind === "prompt") {
      const text = Buffer.from(row.output, "hex").toString("utf8");
      drafts = [{ kind: "prompt", text, meta: model ? { model } : {} }];
    } else if (row.kind === "stdout" || row.kind === "stderr") {
      const key = `${row.attempt_id}:${row.kind}`;
      const decoder = decoders.get(key) ?? new TextDecoder();
      decoders.set(key, decoder);
      const text = decoder.decode(Buffer.from(row.output, "hex"), { stream: true });
      if (row.kind === "stdout") {
        if (row.attempt_id !== null) {
          const reader = files.get(row.attempt_id) ?? new SantaroFiles();
          files.set(row.attempt_id, reader);
          writes = reader.read(text);
        }
        drafts = streamDrafts(row, text, false);
      } else if (text.trim()) {
        drafts = [systemDraft(text, { source: "stderr" })];
      }
    } else {
      if (row.attempt_id !== null && row.status !== "running") {
        const remainder = decoders.get(`${row.attempt_id}:stdout`)?.decode() ?? "";
        writes = files.get(row.attempt_id)?.read(remainder, true) ?? [];
        files.delete(row.attempt_id);
        drafts = streamDrafts(row, remainder, true);
        const stderr = decoders.get(`${row.attempt_id}:stderr`)?.decode() ?? "";
        if (stderr.trim()) drafts.push(systemDraft(stderr, { source: "stderr" }));
        decoders.delete(`${row.attempt_id}:stdout`);
        decoders.delete(`${row.attempt_id}:stderr`);
      }
      const who = row.kind === "attempt" ? (row.model ?? "attempt") : "Task";
      const status = (row.status ?? "").replaceAll("_", " ");
      const head = [who, status].filter(Boolean).join(" ");
      const text = [head, row.exit_code === null ? "" : `exit code ${row.exit_code}`]
        .filter(Boolean)
        .join(" · ");
      drafts.push(
        row.reason
          ? systemDraft(`${text}\n${row.reason}`, { source: "santaro" })
          : systemDraft(text, { source: "santaro" }),
      );
      if (row.kind === "task" && row.status !== "running") models.delete(row.task_id);
    }
    const base = {
      santaro,
      santaroKind: row.kind,
      category: row.category,
      ...(model ? { model } : {}),
      ...(row.status ? { status: row.status } : {}),
    };
    return drafts.map((draft, index) => ({
      id: `${sessionId}:${row.id}${index ? `:${index}` : ""}`,
      sessionId,
      agent: agentOf(model),
      projectPath: row.working_dir ?? "",
      ts: new Date(row.at * 1000).toISOString(),
      // Several events can come from one feed row; keep seq increasing.
      seq: row.id * 1000 + index,
      kind: draft.kind,
      text: draft.text,
      meta: {
        ...draft.meta,
        ...base,
        ...(writes.length && index === drafts.length - 1 ? { santaroWrites: writes } : {}),
      },
    }));
  };

  function eventsFor(row: Row): BatonEvent[] {
    const info = subagent(row);
    const runs = event(row, info);
    const parent = info.parentSessionId;
    const run = runs[runs.length - 1];
    if (row.kind !== "task" || typeof parent !== "string" || !run) return runs;
    const worker = info.title ?? `Task ${row.task_id.slice(0, 8)}`;
    return [
      ...runs,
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
      streams.clear();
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
      // A task's first row comes before the attempt row that names its model.
      for (const row of events) {
        if (row.model && !models.has(row.task_id)) models.set(row.task_id, row.model);
      }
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
