import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatonEvent } from "@baton/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeService } from "../src/agentlink.js";
import { sqlite, watchSantaro } from "../src/santaro.js";
import { silent } from "./helpers.js";

const TASK = "00000000-0000-4000-8000-000000000042";
const TOKEN = "a".repeat(64);
const hex = (text: string) => Buffer.from(text, "utf8").toString("hex").toUpperCase();
const row = (id: number, fields: Record<string, unknown>) => ({
  id,
  task_id: TASK,
  attempt_id: 7,
  model: "claude",
  status: null,
  reason: null,
  exit_code: null,
  output: "",
  at: 1_800_000_000,
  category: "boilerplate_or_feature",
  working_dir: "/work/url-shortener",
  baton_context: JSON.stringify({ title: "Build the shortener", depends_on: [] }),
  ...fields,
});

const stream = [
  JSON.stringify({
    type: "assistant",
    uuid: "u1",
    message: {
      content: [
        { type: "text", text: "Starting Postgres." },
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "docker compose up -d" } },
      ],
    },
  }),
  JSON.stringify({
    type: "user",
    uuid: "u2",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Started" }] },
  }),
].join("\n");

let server: Server | undefined;
let dir: string | undefined;
afterEach(async () => {
  await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
  if (dir) await rm(dir, { recursive: true, force: true });
});

type Register = (dir: string, port: number) => Promise<void>;

async function feedEvents(
  register: Register,
  extra: ReturnType<typeof row>[] = [],
): Promise<BatonEvent[]> {
  {
    const cut = 40;
    const rows = [
      row(1, { kind: "task", attempt_id: null, model: null, status: "running" }),
      row(2, { kind: "attempt", status: "running" }),
      row(3, { kind: "prompt", output: hex("Build a URL shortener with Postgres.") }),
      row(4, { kind: "stdout", output: hex(stream.slice(0, cut)) }),
      row(5, { kind: "stdout", output: hex(`${stream.slice(cut)}\n`) }),
      row(6, { kind: "attempt", status: "completed", exit_code: 0 }),
      ...extra,
    ];
    dir = await mkdtemp(join(tmpdir(), "santaro-feed-"));
    server = createServer((req, res) => {
      const after = Number(new URL(req.url ?? "/", "http://x").searchParams.get("after") ?? 0);
      const ok = req.headers.authorization === `Bearer ${TOKEN}`;
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(ok ? JSON.stringify(rows.filter((r) => r.id > after)) : "");
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await register(dir, port);

    const events: BatonEvent[] = [];
    const stop = watchSantaro(
      {
        publish: async (batch) => {
          events.push(...batch);
        },
      },
      silent,
      dir,
    );
    const deadline = Date.now() + 10_000;
    while (!events.some((e) => e.meta?.status === "completed") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await stop();
    return events;
  }
}

describe("Santaro feed", () => {
  it("turns a delegated run's stream into the same events as a session log", async () => {
    const events = await feedEvents(async (home, port) => {
      writeService(
        {
          name: "santaro",
          http: { url: `http://127.0.0.1:${port}`, token: TOKEN },
          info: { stateDir: "/state" },
        },
        home,
      );
    });
    const run = events.filter((e) => e.sessionId === `santaro:${TASK}`);
    expect(run.map((e) => e.kind)).toEqual([
      "system",
      "system",
      "prompt",
      "reply",
      "tool_call",
      "tool_result",
      "system",
    ]);
    expect(run.every((e) => e.agent === "claude-code")).toBe(true);
    expect(run[2]?.text).toBe("Build a URL shortener with Postgres.");
    expect(run[4]?.text).toContain("docker compose up -d");
    const seqs = run.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(new Set(run.map((e) => e.id)).size).toBe(run.length);
  });

  it("finds a router that wrote only runtime.json in its state directory", async () => {
    const events = await feedEvents(async (home, port) => {
      const state = join(home, "state");
      await mkdir(state);
      await writeFile(
        join(state, "runtime.json"),
        JSON.stringify({ version: 1, port, token: TOKEN }),
      );
      writeService({ name: "santaro", pid: null, info: { stateDir: state } }, home);
    });
    expect(events.some((e) => e.sessionId === `santaro:${TASK}` && e.kind === "prompt")).toBe(true);
  });

  it.each([
    ["failed", ["failed"], true],
    ["timed out", ["timed_out"], true],
    ["retried after failing", ["failed", "running"], undefined],
    ["completed", ["completed"], undefined],
  ])("marks a task that %s", async (_, statuses, failed) => {
    const events = await feedEvents(
      async (home, port) => {
        writeService(
          {
            name: "santaro",
            http: { url: `http://127.0.0.1:${port}`, token: TOKEN },
            info: { stateDir: "/state" },
          },
          home,
        );
      },
      statuses.map((status, index) =>
        row(7 + index, { kind: "task", attempt_id: null, model: null, status }),
      ),
    );
    const last = events.filter((e) => e.sessionId === `santaro:${TASK}`).at(-1);
    expect((last?.meta?.santaro as { failed?: boolean } | undefined)?.failed).toBe(failed);
  });

  it("stays quiet about a saved feed on a Node without SQLite", async () => {
    dir = await mkdtemp(join(tmpdir(), "santaro-saved-feed-"));
    await writeFile(join(dir, "state.db"), "");
    writeService({ name: "santaro", info: { stateDir: dir } }, dir);
    const lookup = vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined);
    const debug = vi.spyOn(silent, "debug");
    const stop = watchSantaro({ publish: async () => {} }, silent, dir);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith("node:sqlite"));
    await stop();
    expect(debug).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it.skipIf(!sqlite())(
    "restores delegated sessions from the saved feed while the router is offline",
    async () => {
      const module = sqlite();
      if (!module) return;
      const { DatabaseSync } = module;
      dir = await mkdtemp(join(tmpdir(), "santaro-saved-feed-"));
      const state = join(dir, "state");
      await mkdir(state);
      const db = new DatabaseSync(join(state, "state.db"));
      db.exec(`CREATE TABLE baton_feed_v2 (
      id INTEGER, task_id TEXT, attempt_id INTEGER, kind TEXT, model TEXT,
      status TEXT, reason TEXT, exit_code INTEGER, output TEXT, at INTEGER,
      category TEXT, working_dir TEXT, baton_context TEXT
    )`);
      const save = db.prepare(
        "INSERT INTO baton_feed_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const item of [
        row(1, {
          kind: "task",
          attempt_id: null,
          model: null,
          status: "running",
          baton_context: JSON.stringify({ title: "Check UI", orchestrator_id: TASK }),
        }),
        row(2, { kind: "attempt", model: "ollama", status: "running" }),
        row(3, { kind: "prompt", model: "ollama", output: hex("Check the UI") }),
        row(4, { kind: "task", attempt_id: null, model: null, status: "completed" }),
      ]) {
        save.run(
          ...[
            item.id,
            item.task_id,
            item.attempt_id,
            (item as Record<string, unknown>).kind,
            item.model,
            item.status,
            item.reason,
            item.exit_code,
            item.output,
            item.at,
            item.category,
            item.working_dir,
            item.baton_context,
          ],
        );
      }
      db.close();
      writeService({ name: "santaro", info: { stateDir: state } }, dir);
      const events: BatonEvent[] = [];
      const stop = watchSantaro(
        {
          publish: async (batch) => {
            events.push(...batch);
          },
        },
        silent,
        dir,
      );
      const deadline = Date.now() + 3000;
      while (!events.some((e) => e.meta?.status === "completed") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await stop();
      expect(
        events.some(
          (e) => e.sessionId === `santaro:${TASK}` && e.agent === "local" && e.kind === "prompt",
        ),
      ).toBe(true);
      expect(
        events.some((e) => e.sessionId === `santaro:${TASK}` && e.meta?.status === "completed"),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.sessionId === `santaro-orchestrator:${TASK}` &&
            (e.meta?.santaro as { parentSessionId?: string } | undefined)?.parentSessionId ===
              `santaro-prompt:${TASK}`,
        ),
      ).toBe(true);
    },
  );
});
