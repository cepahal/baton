import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import {
  type BatonEvent,
  createSantaroStreamParser,
  DomainLabel,
  type Draft,
  SantaroClaims,
  SantaroModel,
  type SantaroStreamParser,
  SantaroUsage,
  systemDraft,
} from "@baton/core";
import type { Logger } from "pino";
import { z } from "zod";
import { agentlinkHome, loopbackEndpoint, readService } from "./agentlink.js";
import { SantaroFiles } from "./santaro-files.js";
import type { EventSink } from "./sink.js";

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
const Context = z.object({
  orchestrator_id: z.uuid().nullish(),
  depends_on: z.array(z.uuid()).max(32).default([]),
  title: z.string().min(1).max(120).nullish(),
  domain: DomainLabel.nullish(),
  depth: z.number().int().min(1).max(8).nullish(),
});

type Endpoint = { url: string; token: string; identity: string };

const Runtime = z.object({
  version: z.literal(1),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1),
});

/**
 * Santaro's live feed endpoint, while the router runs: the registry's `http`, else the
 * `runtime.json` the router writes in its advertised state directory. Routers built before
 * they registered `http` (still held open by Claude Desktop) only write the latter.
 */
function endpoint(home: string): Endpoint | undefined {
  const service = readService("santaro", home);
  const stateDir = service?.info.stateDir;
  const identity = typeof stateDir === "string" ? stateDir : "";
  const live = loopbackEndpoint(service);
  if (live) return { ...live, identity };
  if (!identity) return undefined;
  try {
    const runtime = Runtime.safeParse(
      JSON.parse(readFileSync(join(identity, "runtime.json"), "utf8")),
    );
    if (runtime.success) {
      const { port, token } = runtime.data;
      return { url: `http://127.0.0.1:${port}`, token, identity };
    }
  } catch {
    // No router has run, or it is rewriting the file.
  }
  return undefined;
}

function fetchSantaro(endpoint: Endpoint, path: string, signal?: AbortSignal) {
  return fetch(`${endpoint.url}${path}`, {
    headers: { authorization: `Bearer ${endpoint.token}` },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(1200)])
      : AbortSignal.timeout(1200),
    redirect: "error",
  });
}

/** Restore the same feed from Santaro's database when its router is offline. */
async function savedFeed(stateDir: string, after: number): Promise<Row[]> {
  const file = join(stateDir, "state.db");
  if (!existsSync(file)) return [];
  // Node 22+ exposes SQLite directly. Older supported Nodes keep the live feed.
  const moduleName = "node:sqlite";
  const { DatabaseSync } = await import(moduleName);
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return Feed.parse(
      database.prepare("SELECT * FROM baton_feed_v2 WHERE id > ? ORDER BY id LIMIT 24").all(after),
    );
  } finally {
    database.close();
  }
}

/** Live file claims and recent claim events, while the router runs. */
export async function readSantaroClaims(
  home = agentlinkHome(),
): Promise<SantaroClaims | undefined> {
  const live = endpoint(home);
  if (!live) return undefined;
  try {
    const response = await fetchSantaro(live, "/v1/claims");
    if (response.ok) {
      const parsed = SantaroClaims.safeParse(await response.json());
      if (parsed.success) return parsed.data;
    }
  } catch {
    // An older router has no claims route; the router can also exit mid-read.
  }
  return undefined;
}

export async function readSantaroUsage(home = agentlinkHome()): Promise<SantaroUsage | undefined> {
  const live = endpoint(home);
  if (!live) return undefined;
  try {
    const response = await fetchSantaro(live, "/v1/usage");
    if (response.ok) return SantaroUsage.parse(await response.json());
  } catch {
    // The router can exit between discovery and the read.
  }
  return undefined;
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
    ...(graph?.depth ? { depth: graph.depth } : {}),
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
  home = agentlinkHome(),
): () => Promise<void> {
  const controller = new AbortController();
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
    model === "claude"
      ? "claude-code"
      : model === "local" || model === "opencode" || model === "ollama"
        ? "local"
        : (model ?? "codex");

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
          santaro: {
            role: "orchestrator",
            title: "Orchestrator",
            parentSessionId: `santaro-prompt:${parent.slice("santaro-orchestrator:".length)}`,
          },
          santaroKind: "task",
        },
      },
    ];
  }

  async function poll(): Promise<void> {
    const live = endpoint(home);
    const service = readService("santaro", home);
    const stateDir = service?.info.stateDir;
    const identity = live?.identity || (typeof stateDir === "string" ? stateDir : "");
    if (!identity && !live) return;
    // A different state directory is a different feed: start it from the top.
    if (identity !== databaseIdentity) {
      databaseIdentity = identity;
      cursor = 0;
      decoders.clear();
      files.clear();
      models.clear();
      streams.clear();
    }
    // Cap catch-up work per tick so a busy feeder doesn't monopolize the daemon.
    for (let page = 0; page < 8 && !controller.signal.aborted; page++) {
      let events: Row[] | undefined;
      if (live) {
        try {
          const response = await fetchSantaro(
            live,
            `/v1/events?after=${cursor}`,
            controller.signal,
          );
          if (response.ok) events = Feed.parse(await response.json());
        } catch {
          // The router may have exited after writing its registry entry.
        }
      }
      if (controller.signal.aborted) return;
      if (!events && identity) events = await savedFeed(identity, cursor);
      if (!events) return;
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
  };
}
