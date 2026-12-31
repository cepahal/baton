import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DelegationOrderResponse } from "@baton/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MemoryEventLog } from "../src/event-log.js";
import { Hub } from "../src/hub.js";
import { LocalSessions } from "../src/local-sessions.js";
import { createServer } from "../src/server.js";
import { silent } from "./helpers.js";

vi.mock("../src/santaro-models.js", async () => {
  const { listed } = await import("./santaro-listing.js");
  const models = listed({ claude: true, ollama: ["tiny:4b"] });
  return {
    santaroModels: () => models,
    refreshSantaroModels: async () => models,
    ensureSantaroModels: async () => {},
  };
});

const WORKER = `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ worker: args }) + "\\n");
process.stdout.write(JSON.stringify({ status: "completed", latest: { model: "ollama", answer: "Edited the file" } }));
`;

const PLANNER = `
const fs = require("node:fs");
const request = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ planned: request }) + "\\n");
const local = { id: "ollama:tiny:4b", backend: "ollama", model: "tiny:4b" };
process.stdout.write(JSON.stringify({ intermediate: null, local, reason: "a small change" }));
`;

const CLAUDE = `
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
const chain = process.env.SANTARO_CHAIN;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input, chain: chain ?? null }) + "\\n");
const outdated = input.includes("OLDER-SANTARO");
if (process.env.SANTARO_RECEIPT && !outdated) fs.appendFileSync(process.env.SANTARO_RECEIPT, "");
const nudged = input.includes("You have not delegated anything yet");
const refuses = fs.readFileSync(process.env.FAKE_LOG, "utf8").includes("REFUSES-TO-DELEGATE");
if (nudged && !refuses) fs.appendFileSync(process.env.SANTARO_RECEIPT, "t1 ollama\\n");
const thought = { type: "assistant", message: { content: [{ type: "thinking", thinking: "Weighing the request" }] } };
process.stdout.write(JSON.stringify(thought) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", result: nudged ? "Delegated and done" : "Did it myself" }));
`;

const Entry = z.object({
  planned: z.object({ task: z.string(), orchestrator: z.object({ id: z.string() }) }).optional(),
  args: z.array(z.string()).optional(),
  input: z.string().optional(),
  chain: z.string().nullable().optional(),
  worker: z.array(z.string()).optional(),
});

const Runs = z.object({ runs: z.array(z.object({ id: z.string(), state: z.string() })) });

let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "baton-delegation-run-"));
  log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  writeFileSync(join(dir, "plan"), PLANNER);
  writeFileSync(join(dir, "delegate"), WORKER);
  writeFileSync(join(dir, "claude.cjs"), CLAUDE);
  let claude = join(dir, "claude.cmd");
  if (process.platform === "win32") {
    writeFileSync(claude, `@"${process.execPath}" "${join(dir, "claude.cjs")}" %*\r\n`);
  } else {
    claude = join(dir, "claude");
    writeFileSync(
      claude,
      `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "claude.cjs")}" "$@"\n`,
    );
    chmodSync(claude, 0o755);
  }
  vi.stubEnv("BATON_CLAUDE_BINARY", claude);
  vi.stubEnv("SANTARO_BINARY", process.execPath);
  vi.stubEnv("SANTARO_CONFIG", "");
  vi.stubEnv("AGENTLINK_HOME", dir);
  vi.stubEnv("FAKE_LOG", log);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function turn(body: Record<string, unknown>, workers = ["claude-code:haiku"]) {
  const hub = new Hub({
    log: new MemoryEventLog({ maxBytes: 4 * 1024 * 1024 }),
    activeWindowMs: 100_000,
    logger: silent,
  });
  const catalog = new LocalSessions(silent, hub);
  const app = await createServer(hub, silent, { localSessions: catalog });
  const headers = { host: "127.0.0.1" };
  const url = "/local/delegation";
  const saved = await app.inject({
    url: "/local/delegation-order",
    method: "PUT",
    headers,
    payload: workers,
  });
  expect(saved.statusCode).toBe(200);
  const sent = await app.inject({ url, method: "POST", headers, payload: body });
  expect(sent.statusCode, sent.body).toBe(202);
  const state = await vi.waitFor(
    async () => {
      const [run] = Runs.parse((await app.inject({ url, headers })).json()).runs;
      expect(run?.state).not.toBe("running");
      return run?.state;
    },
    { timeout: 30_000, interval: 50 },
  );
  const [record] = [...catalog.conversations.records.values()];
  const order = DelegationOrderResponse.parse(
    (await app.inject({ url: "/local/delegation-order", headers })).json(),
  );
  await app.close();
  const calls = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => Entry.parse(JSON.parse(line)));
  return {
    state,
    picks: order.picks,
    text: record?.events.map((event) => event.text ?? "").join("\n") ?? "",
    planned: calls.flatMap((call) => (call.planned ? [call.planned] : [])),
    agent: calls.filter((call) => call.args),
    worker: calls.flatMap((call) => (call.worker ? [call.worker] : [])),
  };
}

const project = (message: string) => ({
  message,
  project: { directory: dir },
  agent: "claude-code",
  model: "haiku",
  effort: "medium",
});

describe("a delegation turn", () => {
  it("asks Santaro for the flow and makes the orchestrator delegate", async () => {
    const result = await turn(project("Fix the typo"));

    expect(result.planned).toEqual([
      expect.objectContaining({
        task: "Fix the typo",
        orchestrator: expect.objectContaining({ id: "claude-code:haiku" }),
      }),
    ]);
    expect(result.agent).toHaveLength(2);
    expect(result.agent[0]?.chain).toBe('[{"backend":"ollama","model":"tiny:4b"}]');
    expect(result.agent[0]?.args).toContain("Read,Glob,Grep");
    expect(result.agent[1]?.args).toContain("--resume");
    expect(result.text).toContain("Qwen's delegation plan: Local · tiny:4b. a small change");
    expect(result.text).toContain("Weighing the request");
    expect(result.agent[0]?.args).toContain("stream-json");
    expect(result.text).toContain("Delegated and done");
    expect(result.state).toBe("ready");
    expect(result.picks).toEqual({
      task: "Fix the typo",
      reason: "a small change",
      agents: [{ id: "ollama:tiny:4b", label: "Local · tiny:4b", local: true }],
    });
  }, 60_000);

  it("fails loudly when the orchestrator still delegates nothing", async () => {
    const result = await turn(project("REFUSES-TO-DELEGATE"));

    expect(result.agent).toHaveLength(2);
    expect(result.state).toBe("failed");
    expect(result.text).toContain("finished without delegating anything");
  }, 60_000);

  it("says so when Santaro never opens the delegation record", async () => {
    const result = await turn(project("OLDER-SANTARO"));

    expect(result.agent).toHaveLength(1);
    expect(result.state).toBe("failed");
    expect(result.text).toContain("Santaro never opened the delegation record");
    expect(result.text).toContain("Did it myself");
  }, 60_000);

  it("uses only the orchestrator when delegation is off", async () => {
    const result = await turn({
      message: "Fix the typo",
      orchestratorOnly: true,
      directory: dir,
      agent: "claude-code",
      model: "haiku",
      effort: "medium",
    });

    expect(result.planned).toEqual([]);
    expect(result.agent).toHaveLength(1);
    expect(result.agent[0]?.chain).toBeNull();
    expect(result.agent[0]?.args).toContain("acceptEdits");
    expect(result.agent[0]?.args).not.toContain("--tools");
    const sent = [...(result.agent[0]?.args ?? []), result.agent[0]?.input].join("\n");
    expect(sent).toContain("Delegation is off");
    expect(result.state).toBe("ready");
    expect(result.picks).toBeUndefined();
  }, 60_000);

  it("asks before handing an open delegation to another model, then switches on the next turn", async () => {
    const hub = new Hub({
      log: new MemoryEventLog({ maxBytes: 4 * 1024 * 1024 }),
      activeWindowMs: 100_000,
      logger: silent,
    });
    const catalog = new LocalSessions(silent, hub);
    const app = await createServer(hub, silent, { localSessions: catalog });
    const headers = { host: "127.0.0.1" };
    const call = (method: "PUT" | "POST", url: string, payload: object) =>
      app.inject({ url: `/local/${url}`, method, headers, payload });
    const settled = () =>
      vi.waitFor(
        () => {
          const [record] = [...catalog.conversations.records.values()];
          expect(record?.run.state).toBe("ready");
          return record;
        },
        { timeout: 30_000, interval: 50 },
      );
    await call("PUT", "delegation-order", ["claude-code:haiku"]);
    const alone = { orchestratorOnly: true, directory: dir, model: "haiku" };
    const started = await call("POST", "delegation", { message: "Remember plum", ...alone });
    const { id } = z.object({ id: z.string() }).parse(started.json());

    const order = ["claude-code:sonnet"];
    const during = await call("POST", "delegation-handoff", { order });
    expect(during.json()).toEqual({
      status: "confirm",
      delegations: [{ id, title: "Remember plum" }],
    });
    const confirmed = await call("POST", "delegation-handoff", { order, confirmed: true });
    expect(confirmed.json()).toEqual({ status: "saved", order });
    const first = await settled();
    expect(first?.run).toMatchObject({ model: "haiku", handoff: "claude-code:sonnet" });

    await call("POST", "delegation", { message: "Go on", session: id });
    const second = await settled();
    expect(second?.run.model).toBe("sonnet");
    expect(second?.run.handoff).toBeUndefined();
    await app.close();
    const launches = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => Entry.parse(JSON.parse(line)).args ?? []);
    expect(launches.map((args) => args[args.indexOf("--model") + 1])).toEqual(["haiku", "sonnet"]);
    expect(launches[1]).toEqual(expect.arrayContaining(["--resume", id]));
  }, 60_000);

  it("lets a local model do the work itself through Santaro, with no other CLI", async () => {
    const result = await turn(
      {
        message: "Add a readme",
        orchestratorOnly: true,
        directory: dir,
        agent: "ollama",
        model: "ollama/tiny:4b",
        effort: "default",
      },
      ["ollama:tiny:4b"],
    );

    expect(result.state).toBe("ready");
    expect(result.text).toContain("Edited the file");
    expect(result.agent).toEqual([]);
    expect(result.worker).toHaveLength(1);
    expect(result.worker[0]).toEqual(
      expect.arrayContaining(["--dir", dir, "--model", "ollama", "--model-name", "tiny:4b"]),
    );
  });
});
