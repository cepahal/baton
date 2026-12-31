import type { CanvasPositions, SessionInfo } from "@baton/core";
import { describe, expect, it } from "vitest";
import {
  CARD_H,
  CARD_W,
  type CanvasLink,
  PITCH,
  personalLayout,
  taskKeys,
  taskTitle,
  trunkLinks,
} from "../src/lib/canvas-model.js";
import { alongOf, DEFAULT_FLOW, FlowDirection, flowPoint } from "../src/lib/flow.js";

const run = (sessionId: string, santaro: SessionInfo["santaro"]): SessionInfo => ({
  agent: "codex",
  sessionId,
  projectPath: "/work/app",
  projectName: "app",
  lastActivity: "2026-12-01T00:00:00.000Z",
  events: 1,
  santaro,
});

const task = (name: string, workers: number, chain = false): SessionInfo[] => {
  const root = `santaro-orchestrator:${name}`;
  return [
    run(root, { role: "orchestrator", title: `Fix ${name}` }),
    ...Array.from({ length: workers }, (_, i) =>
      run(`santaro:${name}-${i}`, {
        role: "subagent",
        parentSessionId: root,
        ...(chain && i > 0 ? { dependencies: [`santaro:${name}-${i - 1}`] } : {}),
      }),
    ),
  ];
};

const overlapping = (positions: CanvasPositions) => {
  const all = Object.values(positions);
  return all.some((a, i) =>
    all.slice(i + 1).some((b) => Math.abs(a.x - b.x) < CARD_W && Math.abs(a.y - b.y) < CARD_H),
  );
};

const acrossOf = (flow: FlowDirection, spot: { x: number; y: number }) =>
  flow === "left-to-right" ? spot.y : spot.x;

const spotOf = (positions: CanvasPositions, id: string) =>
  positions[`session:${id}`] ?? { x: Number.NaN, y: Number.NaN };

describe.each(FlowDirection.options)("task layout %s", (flow) => {
  const lay = (
    sessions: readonly SessionInfo[],
    previous?: CanvasPositions,
    pinned?: ReadonlySet<string>,
  ) => personalLayout(sessions, previous, pinned, flow);
  const depths = (positions: CanvasPositions, cards: readonly SessionInfo[]) =>
    cards.map((card) => alongOf(flow, spotOf(positions, card.sessionId)));
  const levels = (positions: CanvasPositions, cards: readonly SessionInfo[]) => {
    const all = depths(positions, cards);
    return new Set(all.map((at) => Math.round((at - Math.min(...all)) / PITCH[flow].along))).size;
  };

  it("keeps one task's runs together under its own name", () => {
    const [lead, worker] = task("login", 1) as [SessionInfo, SessionInfo];
    const [other] = task("other", 0) as [SessionInfo];
    const keyOf = taskKeys([lead, worker, other]);
    expect(keyOf(worker)).toBe(keyOf(lead));
    expect(keyOf(other)).not.toBe(keyOf(lead));
    expect(taskTitle(lead).title).toBe("app · Fix login");
  });

  it("puts a chat in the same box as the runs it delegated", () => {
    const chat = run("7c3b7f10", undefined);
    const worker = run("santaro:w", {
      role: "subagent",
      parentSessionId: "santaro-orchestrator:7c3b7f10",
    });
    const unrelated = run("9d1e", undefined);
    const keyOf = taskKeys([chat, worker, unrelated]);
    expect(keyOf(chat)).toBe(keyOf(worker));
    expect(keyOf(unrelated)).not.toBe(keyOf(chat));
    const layout = lay([worker, chat]);
    const [parent, child] = [spotOf(layout, chat.sessionId), spotOf(layout, worker.sessionId)];
    expect(acrossOf(flow, child)).toBe(acrossOf(flow, parent));
    expect(alongOf(flow, child)).toBe(alongOf(flow, parent) + PITCH[flow].along);
  });

  it("takes its shape from how the work depended on itself", () => {
    const fan = task("fan", 3);
    const chain = task("chain", 3, true);
    const layout = lay([...fan, ...chain]);
    expect(levels(layout, fan)).toBe(2);
    expect(levels(layout, chain)).toBe(4);
    expect(overlapping(layout)).toBe(false);
  });

  it("hangs side-by-side runs a little unevenly, the same way every time", () => {
    const fan = task("fan", 4);
    const layout = lay(fan);
    expect(new Set(depths(layout, fan.slice(1))).size).toBeGreaterThan(1);
    expect(lay(fan)).toEqual(layout);
  });

  it("adds new sessions without moving the ones already placed", () => {
    const first = [...task("a", 2), ...task("b", 1)];
    const before = lay(first);
    const after = lay([...first, ...task("a", 3).slice(3), ...task("c", 2)], before);
    for (const [key, spot] of Object.entries(before)) expect(after[key]).toEqual(spot);
    expect(Object.keys(after)).toHaveLength(Object.keys(before).length + 4);
    expect(overlapping(after)).toBe(false);
  });

  it("sets each check level with the work it checks, downstream of it", () => {
    const cards = task("checked", 3);
    const check = run("santaro:check", {
      role: "subagent",
      parentSessionId: "santaro-orchestrator:checked",
      dependencies: ["santaro:checked-2"],
    });
    const layout = lay([...cards, check]);
    const checked = spotOf(layout, "santaro:checked-2");
    const checker = spotOf(layout, check.sessionId);
    expect(acrossOf(flow, checker)).toBe(acrossOf(flow, checked));
    expect(alongOf(flow, checker)).toBeGreaterThan(alongOf(flow, checked));
  });

  it("keeps a task that grows next to a neighbour from spreading over it", () => {
    let seen = [...task("a", 1), ...task("b", 1), ...task("c", 1)];
    let layout = lay(seen);
    for (let workers = 2; workers <= 6; workers++) {
      seen = [...seen, task("a", workers).at(-1) as SessionInfo];
      layout = lay(seen, layout);
    }
    const area = (name: string) => {
      const spots = seen
        .filter((card) => taskKeys(seen)(card).endsWith(`task:${name}`))
        .flatMap((card) => layout[`session:${card.sessionId}`] ?? []);
      return {
        left: Math.min(...spots.map((s) => s.x)),
        right: Math.max(...spots.map((s) => s.x)) + CARD_W,
        top: Math.min(...spots.map((s) => s.y)),
        bottom: Math.max(...spots.map((s) => s.y)) + CARD_H,
      };
    };
    for (const other of ["b", "c"]) {
      const [a, b] = [area("a"), area(other)];
      expect(a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top).toBe(
        false,
      );
    }
    expect(overlapping(layout)).toBe(false);
  });

  it("re-places a task spread across its neighbours, unless it was placed by hand", () => {
    const spread = [...task("a", 1), ...task("b", 0)];
    const stale = {
      "session:santaro-orchestrator:a": flowPoint(flow, 0, 0),
      "session:santaro:a-0": flowPoint(flow, 2000, 1000),
      "session:santaro-orchestrator:b": flowPoint(flow, 1000, 500),
    };
    const tidied = lay(spread, stale);
    const gap = (positions: CanvasPositions) =>
      Math.abs(
        acrossOf(flow, spotOf(positions, "santaro:a-0")) -
          acrossOf(flow, spotOf(positions, "santaro-orchestrator:a")),
      );
    expect(gap(tidied)).toBeLessThan(flow === "left-to-right" ? CARD_H : CARD_W);
    expect(tidied["session:santaro-orchestrator:b"]).toEqual(
      stale["session:santaro-orchestrator:b"],
    );
    expect(lay(spread, tidied)).toEqual(tidied);
    expect(lay(spread, stale, new Set(["session:santaro:a-0"]))).toEqual(stale);
  });

  it("does not put a new task where a filtered-out one was", () => {
    const hidden = lay(task("a", 2));
    const shown = lay(task("b", 2), hidden);
    expect(overlapping({ ...hidden, ...shown })).toBe(false);
  });
});

describe("flow direction", () => {
  it("lays out top to bottom unless told otherwise", () => {
    const cards = task("a", 3, true);
    expect(DEFAULT_FLOW).toBe("top-to-bottom");
    expect(personalLayout(cards)).toEqual(personalLayout(cards, {}, new Set(), "top-to-bottom"));
  });
});

describe("trunkLinks", () => {
  const link = (source: string, target: string, over: Partial<CanvasLink> = {}): CanvasLink => ({
    key: `${source}|${target}`,
    source,
    target,
    label: "",
    shared: [],
    level: "none",
    directed: true,
    santaro: true,
    ...over,
  });

  it("drops a parent line that a dependency already implies", () => {
    const links = [
      link("root", "work"),
      link("root", "check"),
      link("work", "check", { label: "Verifies" }),
    ];
    expect(trunkLinks(links).map((item) => item.key)).toEqual(["root|work", "work|check"]);
  });

  it("drops shared-file lines between cards a parent line already joins", () => {
    const sharedFiles = { label: "2 shared files", directed: false };
    const links = [
      link("root", "a"),
      link("root", "b"),
      link("a", "b", sharedFiles),
      link("b", "elsewhere", sharedFiles),
    ];
    expect(trunkLinks(links).map((item) => item.key)).toEqual(["root|a", "root|b", "b|elsewhere"]);
  });
});
