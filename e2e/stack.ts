import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentId,
  EventsResponse,
  HandoffsResponse,
  parseSession,
  type SessionInfo,
  SessionsResponse,
} from "@baton/core";
import type { Page } from "@playwright/test";

export const TOKEN = process.env.BATON_TOKEN ?? "baton-multi-machine-test-token";
export const BASE = `http://127.0.0.1:${process.env.BATON_TEST_PORT ?? "17777"}`;
const ROOT = join(import.meta.dirname, "..");
const FIXTURES = join(ROOT, "packages/core/test/fixtures");

export const MACHINES = {
  alice: { fixture: "heavy-tools.jsonl", agent: "claude-code" },
  bob: { fixture: "api-requests.jsonl", agent: "claude-code" },
  grace: { fixture: "codex/speech-tool.rollout.jsonl", agent: "codex" },
} as const satisfies Record<string, { fixture: string; agent: AgentId }>;
export type Machine = keyof typeof MACHINES;

export function expectedEvents(machine: Machine): number {
  const m = MACHINES[machine];
  return parseSession(m.agent, readFileSync(join(FIXTURES, m.fixture), "utf8")).events.length;
}

function compose(args: readonly string[]): string {
  return execFileSync(
    "docker",
    ["compose", "-f", "docker-compose.test.yml", "-p", "baton-test", ...args],
    { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

export async function cutNetwork(machine: Machine, ms: number): Promise<void> {
  const container = compose(["ps", "-q", machine]);
  const docker = (...args: string[]) => execFileSync("docker", args, { cwd: ROOT });
  docker("network", "disconnect", "baton-test_default", container);
  try {
    await new Promise((r) => setTimeout(r, ms));
  } finally {
    docker("network", "connect", "baton-test_default", container);
  }
}

export const onMachine = (machine: Machine, script: string): string =>
  compose(["exec", "-T", machine, "sh", "-c", script]);

export const nodeOnMachine = (machine: Machine, code: string): string =>
  compose(["exec", "-T", machine, "node", "--input-type=module", "-e", code]);

async function api(path: string): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
  return res.json();
}

export const sessions = async (): Promise<SessionInfo[]> =>
  SessionsResponse.parse(await api("/sessions")).sessions;

export async function sessionOf(machine: Machine): Promise<SessionInfo | undefined> {
  return (await sessions()).find((s) => s.source === machine);
}

export async function eventsOf(sessionId: string) {
  const out: EventsResponse["events"] = [];
  let after = 0;
  for (;;) {
    const page = EventsResponse.parse(await api(`/events?after=${after}&limit=5000`));
    out.push(...page.events.filter((e) => e.event.sessionId === sessionId));
    const last = page.events.at(-1)?.seq;
    if (last === undefined || last >= page.lastSeq) return out;
    after = last;
  }
}

export const handoffs = async () => HandoffsResponse.parse(await api("/handoffs")).handoffs;

export async function until<T>(
  get: () => Promise<T | undefined | false>,
  what: string,
  timeoutMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await get().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function signIn(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForURL(/\/login$/);
  await page.locator("#token").fill(TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname === "/");
}

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP436UNRwzEcQDSEhtBLOt14gAAAABJRU5ErkJggg==",
  "base64",
);
