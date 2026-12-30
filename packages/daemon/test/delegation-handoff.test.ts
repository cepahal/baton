import type { BatonEvent } from "@baton/core";
import { describe, expect, it } from "vitest";
import { buildAgentChoices } from "../src/agent-catalog.js";
import type { Run } from "../src/conversation-store.js";
import {
  affectedBy,
  handoffPrompt,
  openConversations,
  takeOver,
} from "../src/delegation-handoff.js";
import { listed } from "./santaro-listing.js";

const choices = buildAgentChoices(
  listed({ claude: true, codex: ["gpt-6-sol"], agy: true, ollama: ["tiny:4b"] }),
);
const pick = (id: string) => {
  const choice = choices.find((candidate) => candidate.id === id);
  if (!choice) throw new Error(id);
  return choice;
};
const OPUS = "claude-code:opus";
const SONNET = "claude-code:sonnet";
const SOL = "codex:gpt-6-sol";
const AGY = "antigravity:default";

const run = (over: Partial<Run> = {}): Run => ({
  id: "6f0f4bd8-52a5-4d2a-9f4c-1f0e6f0b7a11",
  title: "Task",
  agent: "claude-code",
  model: "opus",
  effort: "max",
  selectedAgents: [],
  state: "running",
  resumed: true,
  cwd: "/work",
  ...over,
});
const event = (
  kind: BatonEvent["kind"],
  text: string,
  ts = "2026-12-23T12:00:00Z",
): BatonEvent => ({
  id: text,
  sessionId: "s",
  agent: "claude-code",
  projectPath: "/work",
  seq: 1,
  ts,
  kind,
  text,
});

describe("which delegations a new order touches", () => {
  it("hands off the ones led by the replaced model", () => {
    const task = run();
    expect(affectedBy([OPUS], [SOL], [task], choices)).toEqual([{ run: task, lead: SOL }]);
  });

  it("follows a handoff that is still waiting for its turn", () => {
    const task = run({ handoff: SONNET });
    expect(affectedBy([SONNET], [SOL], [task], choices)).toEqual([{ run: task, lead: SOL }]);
  });

  it("includes a replaced worker only when delegation is on", () => {
    const task = run();
    expect(affectedBy([OPUS, SOL], [OPUS, AGY], [task], choices)).toEqual([{ run: task }]);
    const alone = run({ orchestratorOnly: true });
    expect(affectedBy([OPUS, SOL], [OPUS, AGY], [alone], choices)).toEqual([]);
  });

  it("counts running, waiting and the latest recent conversation as open", () => {
    const now = Date.parse("2026-12-23T13:00:00Z");
    const running = { run: run(), events: [event("prompt", "a", "2026-12-01T00:00:00Z")] };
    const old = {
      run: run({ state: "ready" }),
      events: [event("prompt", "b", "2026-12-23T01:00:00Z")],
    };
    const latest = { run: run({ state: "failed" }), events: [event("prompt", "c")] };
    expect(openConversations([running, old, latest], now)).toEqual([running, latest]);
    expect(openConversations([latest], now + 48 * 3_600_000)).toEqual([]);
  });
});

describe("taking over a delegation", () => {
  it("resumes the same CLI session with the new model", () => {
    const next = takeOver(run({ handoff: SONNET }), pick(SONNET));
    expect(next).toMatchObject({ model: "sonnet", resumed: true });
    expect(next.handoff).toBeUndefined();
    expect(next.reread).toBeUndefined();
  });

  it("starts a new session that rereads everything on another CLI", () => {
    const next = takeOver(run(), pick(SOL));
    expect(next).toMatchObject({ agent: "codex", model: "gpt-6-sol", effort: "medium" });
    expect(next).toMatchObject({ resumed: false, reread: true });
    expect(next.cliSession).not.toBe(next.id);
    const back = takeOver({ ...next, externalSessionId: "thread" }, pick(OPUS));
    expect(back.externalSessionId).toBeUndefined();
    expect(back.cliSession).not.toBe(next.cliSession);
  });

  it("rereads when the first turn never opened a session", () => {
    expect(takeOver(run({ resumed: false }), pick(SONNET)).reread).toBe(true);
  });

  it("puts every earlier turn in the prompt and the new message last", () => {
    const events = [
      event("prompt", "first"),
      event("tool_call", "Read a.ts"),
      ...Array.from({ length: 30 }, (_, index) => event("reply", `answer ${index}`)),
      event("prompt", "newest"),
      event("system", "Running"),
    ];
    const text = handoffPrompt(run(), "newest", events);
    expect(text).toContain("User: first");
    expect(text).toContain("Tool call: Read a.ts");
    expect(text).toContain("Assistant: answer 0");
    expect(text.match(/newest/g)).toHaveLength(1);
    expect(text.endsWith("User: newest")).toBe(true);
  });
});
