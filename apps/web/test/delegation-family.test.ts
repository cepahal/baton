import type { CanvasPositions, SessionInfo } from "@baton/core";
import { describe, expect, it } from "vitest";
import { buildCanvas, cardKey, familyLayout } from "../src/lib/canvas-model.js";
import { familyOf } from "../src/lib/delegation-family.js";
import { alongOf, FlowDirection } from "../src/lib/flow.js";

const session = (sessionId: string, santaro?: SessionInfo["santaro"]): SessionInfo => ({
  sessionId,
  agent: "claude-code",
  projectPath: "/work/app",
  projectName: "app",
  lastActivity: "2026-11-02T12:00:00.000Z",
  events: 1,
  ...(santaro ? { santaro } : {}),
});

const prompt = session("santaro-prompt:r", { role: "prompt" });
const lead = session("santaro-orchestrator:r", {
  role: "orchestrator",
  parentSessionId: "santaro-prompt:r",
});
const worker = session("santaro:a", {
  role: "subagent",
  parentSessionId: "santaro-orchestrator:r",
});
const grandchild = session("santaro:b", { role: "subagent", parentSessionId: "santaro:a" });
const other = session("unrelated");
const all = [grandchild, other, worker, lead, prompt];
const ids = (list: readonly SessionInfo[]) => list.map((item) => item.sessionId);

describe("familyOf", () => {
  it("brings a conversation's prompt and every delegation, head first", () => {
    expect(ids(familyOf(lead.sessionId, all))).toEqual([
      prompt.sessionId,
      lead.sessionId,
      worker.sessionId,
      grandchild.sessionId,
    ]);
  });

  it("brings only what a single subagent delegated", () => {
    expect(ids(familyOf(worker.sessionId, all))).toEqual([worker.sessionId, grandchild.sessionId]);
    expect(ids(familyOf(other.sessionId, all))).toEqual([other.sessionId]);
  });
});

describe("collapsed delegations on the canvas", () => {
  const head = { x: 0, y: 0 };
  const positions: CanvasPositions = familyLayout(familyOf(lead.sessionId, all), head);
  const cards = (expanded: Set<string>) =>
    buildCanvas(all, positions, { expanded }).groups.flatMap((group) => group.cards);

  it("shows only the head, with a count, until it is expanded", () => {
    const [only, ...rest] = cards(new Set());
    expect(rest).toEqual([]);
    expect(only?.session.sessionId).toBe(prompt.sessionId);
    expect(only?.attached).toEqual({ count: 3, expanded: false });
  });

  it.each(FlowDirection.options)("drops each delegation past what spawned it, %s", (flow) => {
    const spot = { x: 500, y: 300 };
    const laid = familyLayout(familyOf(lead.sessionId, all), spot, flow);
    const depth = (item: SessionInfo) =>
      alongOf(flow, laid[cardKey(item.sessionId)] ?? { x: Number.NaN, y: Number.NaN });
    expect(laid[cardKey(prompt.sessionId)]).toEqual(spot);
    expect(depth(lead)).toBeGreaterThan(depth(prompt));
    expect(depth(worker)).toBeGreaterThan(depth(lead));
    expect(depth(grandchild)).toBeGreaterThan(depth(worker));
    expect(familyLayout([], spot, flow)).toEqual({});
  });

  it("shows every delegation once expanded", () => {
    expect(cards(new Set([prompt.sessionId]))).toHaveLength(4);
  });
});
