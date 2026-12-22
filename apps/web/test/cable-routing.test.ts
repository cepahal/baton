import type { CanvasPositions, SessionInfo } from "@baton/core";
import { describe, expect, it } from "vitest";
import {
  type Box,
  type Cable,
  cablePath,
  cardsCrossed,
  crossings,
  type Point,
  routeCables,
} from "../src/lib/cable-routing.js";
import {
  CARD_H,
  CARD_W,
  type CanvasLink,
  personalLayout,
  taskKeys,
  taskTitle,
  trunkLinks,
} from "../src/lib/canvas-model.js";

const box = (x: number, y: number): Box => ({ x, y, width: CARD_W, height: CARD_H });
const cable = (source: string, target: string, rank = 0): Cable => ({
  id: `${source}>${target}`,
  source,
  target,
  rank,
});

const orthogonal = (points: readonly Point[]) =>
  points.slice(1).every((point, i) => point.x === points[i]?.x || point.y === points[i]?.y);

const through = (points: readonly Point[], card: Box) =>
  points.slice(1).some((point, i) => {
    const from = points[i] as Point;
    return (
      Math.max(from.x, point.x) > card.x &&
      Math.min(from.x, point.x) < card.x + card.width &&
      Math.max(from.y, point.y) > card.y &&
      Math.min(from.y, point.y) < card.y + card.height
    );
  });

describe("routeCables", () => {
  const tangle = () => {
    const boxes = new Map<string, Box>();
    for (let i = 0; i < 6; i++) {
      boxes.set(`up${i}`, box(i * 292, 0));
      boxes.set(`down${i}`, box(i * 292, 408));
    }
    const cables: Cable[] = [];
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < 6; j++) cables.push(cable(`up${i}`, `down${j}`));
    return { boxes, cables };
  };

  it("draws every cable, however tangled, without passing over a card", () => {
    const { boxes, cables } = tangle();
    const routes = routeCables(boxes, cables);
    expect(routes.size).toBe(cables.length);
    for (const route of routes.values())
      expect(cardsCrossed(route.points, [...boxes.values()])).toBe(0);
  });

  it("runs in right angles from the source card to the target card", () => {
    const { boxes, cables } = tangle();
    for (const [id, route] of routeCables(boxes, cables)) {
      const [source, target] = id.split(">") as [string, string];
      expect(orthogonal(route.points)).toBe(true);
      expect(route.points[0]?.y).toBe((boxes.get(source)?.y ?? 0) + CARD_H);
      expect(route.points.at(-1)?.y).toBe(boxes.get(target)?.y);
    }
  });

  it("bundles the cables into one card without crossing each other", () => {
    const boxes = new Map<string, Box>([["sink", box(1200, 408)]]);
    for (let i = 0; i < 5; i++) boxes.set(`s${i}`, box(i * 292, 0));
    const routes = [
      ...routeCables(
        boxes,
        ["s0", "s1", "s2", "s3", "s4"].map((s) => cable(s, "sink")),
      ).values(),
    ];
    for (const [i, a] of routes.entries())
      for (const b of routes.slice(i + 1)) expect(crossings(a.points, b.points)).toBe(0);
  });

  it("runs round the outside when every gap in between is filled", () => {
    const wall = Array.from({ length: 7 }, (_, i) => box(i * CARD_W, 204));
    const boxes = new Map<string, Box>([
      ["top", box(600, 0)],
      ["bottom", box(600, 408)],
      ...wall.map((card, i): [string, Box] => [`wall${i}`, card]),
    ]);
    const route = routeCables(boxes, [cable("top", "bottom")]).get("top>bottom");
    expect(cardsCrossed(route?.points ?? [], wall)).toBe(0);
    expect(Math.min(...(route?.points.map((point) => point.x) ?? []))).toBeLessThan(0);
  });

  it("passes over a card only when there is no way round", () => {
    const lid: Box = { x: -1000, y: 150, width: 3000, height: 100 };
    const boxes = new Map<string, Box>([
      ["top", box(0, 0)],
      ["lid", lid],
      ["bottom", box(0, 408)],
    ]);
    const route = routeCables(boxes, [cable("top", "bottom")]).get("top>bottom");
    expect(cardsCrossed(route?.points ?? [], [lid])).toBe(1);
    expect(route?.points.at(-1)?.y).toBe(408);
  });

  it("draws bends as curves and lets long runs sag", () => {
    const path = cablePath([
      { x: 0, y: 0 },
      { x: 0, y: 100 },
      { x: 400, y: 100 },
      { x: 400, y: 200 },
    ]);
    expect(path).toBe(
      "M 0 0 L 0 70 Q 0 100 30 100 Q 200 115.1 370 100 Q 400 100 400 130 L 400 200",
    );
  });

  it("goes around a card that stands between the two ends", () => {
    const boxes = new Map([
      ["top", box(300, 0)],
      ["middle", box(300, 204)],
      ["bottom", box(300, 408)],
    ]);
    const route = routeCables(boxes, [cable("top", "bottom")]).get("top>bottom");
    expect(through(route?.points ?? [], boxes.get("middle") as Box)).toBe(false);
    expect(route?.points.length).toBeGreaterThan(2);
  });
});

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

const heights = (positions: CanvasPositions, cards: readonly SessionInfo[]) =>
  cards.map((card) => positions[`session:${card.sessionId}`]?.y ?? 0);

const rows = (positions: CanvasPositions, cards: readonly SessionInfo[]) => {
  const all = heights(positions, cards);
  return new Set(all.map((y) => Math.round((y - Math.min(...all)) / (CARD_H + 72)))).size;
};

describe("task layout", () => {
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
    const layout = personalLayout([worker, chat]);
    expect(layout["session:santaro:w"]?.x).toBe(layout["session:7c3b7f10"]?.x);
  });

  it("takes its shape from how the work depended on itself", () => {
    const fan = task("fan", 3);
    const chain = task("chain", 3, true);
    const layout = personalLayout([...fan, ...chain]);
    expect(rows(layout, fan)).toBe(2);
    expect(rows(layout, chain)).toBe(4);
    expect(overlapping(layout)).toBe(false);
  });

  it("hangs side-by-side runs a little unevenly, the same way every time", () => {
    const fan = task("fan", 4);
    const layout = personalLayout(fan);
    expect(new Set(heights(layout, fan.slice(1))).size).toBeGreaterThan(1);
    expect(personalLayout(fan)).toEqual(layout);
  });

  it("adds new sessions without moving the ones already placed", () => {
    const first = [...task("a", 2), ...task("b", 1)];
    const before = personalLayout(first);
    const after = personalLayout([...first, ...task("a", 3).slice(3), ...task("c", 2)], before);
    for (const [key, spot] of Object.entries(before)) expect(after[key]).toEqual(spot);
    expect(Object.keys(after)).toHaveLength(Object.keys(before).length + 4);
    expect(overlapping(after)).toBe(false);
  });

  it("sets each check directly under the work it checks", () => {
    const cards = task("checked", 3);
    const check = run("santaro:check", {
      role: "subagent",
      parentSessionId: "santaro-orchestrator:checked",
      dependencies: ["santaro:checked-2"],
    });
    const layout = personalLayout([...cards, check]);
    expect(layout["session:santaro:check"]?.x).toBe(layout["session:santaro:checked-2"]?.x);
  });

  it("keeps a task that grows next to a neighbour from spreading over it", () => {
    let seen = [...task("a", 1), ...task("b", 1), ...task("c", 1)];
    let layout = personalLayout(seen);
    for (let workers = 2; workers <= 6; workers++) {
      seen = [...seen, task("a", workers).at(-1) as SessionInfo];
      layout = personalLayout(seen, layout);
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
      "session:santaro-orchestrator:a": { x: 0, y: 0 },
      "session:santaro:a-0": { x: 2000, y: 1000 },
      "session:santaro-orchestrator:b": { x: 1000, y: 500 },
    };
    const tidied = personalLayout(spread, stale);
    const gap = (positions: CanvasPositions) =>
      Math.abs(
        (positions["session:santaro:a-0"]?.x ?? 0) -
          (positions["session:santaro-orchestrator:a"]?.x ?? 0),
      );
    expect(gap(tidied)).toBeLessThan(CARD_W);
    expect(tidied["session:santaro-orchestrator:b"]).toEqual(
      stale["session:santaro-orchestrator:b"],
    );
    expect(personalLayout(spread, tidied)).toEqual(tidied);
    expect(personalLayout(spread, stale, new Set(["session:santaro:a-0"]))).toEqual(stale);
  });

  it("does not put a new task where a filtered-out one was", () => {
    const hidden = personalLayout(task("a", 2));
    const shown = personalLayout(task("b", 2), hidden);
    expect(overlapping({ ...hidden, ...shown })).toBe(false);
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
