export type Point = { x: number; y: number };
export type Box = Point & { width: number; height: number; group?: string | undefined };
export type Cable = { id: string; source: string; target: string; rank: number };
export type Route = { points: Point[] };

export const MAX_CROSSINGS = 7;
const PORT_GAP = 16;
const CLEAR = 28;
const LANE = 6;
const MAX_LANE_OFFSET = 18;
const EDGE = 14;
const EDGE_LANES = 5;
const RAIL = 56;
const THROUGH_COST = 20;
const CARD_LIMIT = 2;
const OVER_LIMIT_COST = 1000;
const EXCESS_COST = 10;

type Plan = {
  cable: Cable;
  from: Box;
  to: Box;
  exit: "top" | "bottom";
  entry: "top" | "bottom";
  start: Point;
  end: Point;
  channel: number;
  riser: number | undefined;
};

const centre = (box: Box) => box.x + box.width / 2;
const bottom = (box: Box) => box.y + box.height;

function sides(from: Box, to: Box): Pick<Plan, "exit" | "entry"> {
  if (to.y >= bottom(from) + 16) return { exit: "bottom", entry: "top" };
  if (from.y >= bottom(to) + 16) return { exit: "top", entry: "bottom" };
  return { exit: "bottom", entry: "bottom" };
}

function blocks(box: Box, x: number, top: number, low: number): boolean {
  return x > box.x && x < box.x + box.width && low > box.y && top < bottom(box);
}

function riserFor(plan: Plan, boxes: readonly Box[]): number | undefined {
  const near = plan.exit === "bottom" ? plan.start.y + CLEAR : plan.start.y - CLEAR;
  const top = Math.min(near, plan.channel);
  const low = Math.max(near, plan.channel);
  const others = boxes.filter((box) => box !== plan.from && box !== plan.to);
  const count = (x: number) => others.filter((box) => blocks(box, x, top, low)).length;
  if (count(plan.start.x) === 0) return undefined;
  const gutters = [plan.to.x - CLEAR, plan.to.x + plan.to.width + CLEAR];
  gutters.sort(
    (a, b) => count(a) - count(b) || Math.abs(a - plan.start.x) - Math.abs(b - plan.start.x),
  );
  return gutters[0];
}

function plan(cables: readonly Cable[], boxes: ReadonlyMap<string, Box>): Plan[] {
  const incoming = new Map<string, Cable[]>();
  for (const cable of cables) {
    if (!boxes.has(cable.source) || !boxes.has(cable.target)) continue;
    const list = incoming.get(cable.target) ?? [];
    list.push(cable);
    incoming.set(cable.target, list);
  }
  const all = [...boxes.values()];
  const plans: Plan[] = [];
  for (const [target, list] of incoming) {
    const to = boxes.get(target) as Box;
    const x = (cable: Cable) => centre(boxes.get(cable.source) as Box);
    list.sort((a, b) => x(a) - x(b) || a.id.localeCompare(b.id));
    for (const [index, cable] of list.entries()) {
      const from = boxes.get(cable.source) as Box;
      const { exit, entry } = sides(from, to);
      const offset = (index - (list.length - 1) / 2) * PORT_GAP;
      const start = { x: centre(from), y: exit === "top" ? from.y : bottom(from) };
      const end = { x: centre(to) + offset, y: entry === "top" ? to.y : bottom(to) };
      const channel =
        entry === "top"
          ? end.y - CLEAR
          : exit === "top"
            ? end.y + CLEAR
            : Math.max(bottom(from), bottom(to)) + CLEAR;
      const next: Plan = { cable, from, to, exit, entry, start, end, channel, riser: undefined };
      next.riser = riserFor(next, all);
      plans.push(next);
    }
  }
  return plans;
}

function lanes<T extends number>(
  plans: readonly Plan[],
  value: (plan: Plan) => T | undefined,
): Map<Plan, number> {
  const channels = new Map<number, Plan[]>();
  for (const item of plans) {
    const at = value(item);
    if (at === undefined) continue;
    const key = Math.round(at / 8);
    const list = channels.get(key) ?? [];
    list.push(item);
    channels.set(key, list);
  }
  const offsets = new Map<Plan, number>();
  for (const list of channels.values()) {
    const reach = new Map<string, number>();
    for (const item of list) {
      const span = Math.abs(item.start.x - item.end.x);
      reach.set(item.cable.source, Math.max(span, reach.get(item.cable.source) ?? 0));
    }
    const sources = [...reach.keys()].sort(
      (a, b) => (reach.get(a) ?? 0) - (reach.get(b) ?? 0) || a.localeCompare(b),
    );
    const step = Math.min(LANE, (MAX_LANE_OFFSET * 2) / Math.max(1, sources.length - 1));
    for (const item of list) {
      const lane = (sources.indexOf(item.cable.source) - (sources.length - 1) / 2) * step;
      offsets.set(item, item.exit === "bottom" ? lane : -lane);
    }
  }
  return offsets;
}

export function simplify(points: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const point of points) {
    const last = out.at(-1);
    if (last && last.x === point.x && last.y === point.y) continue;
    const before = out.at(-2);
    if (
      before &&
      last &&
      ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y))
    )
      out.pop();
    out.push(point);
  }
  return out;
}

function points(item: Plan, lane: number, riserLane: number): Point[] {
  const { start, end } = item;
  const channel = item.channel + lane;
  const path = [start];
  if (item.riser !== undefined) {
    const first = start.y + (item.exit === "bottom" ? CLEAR - 8 : 8 - CLEAR) + lane;
    const riser = item.riser + riserLane;
    path.push({ x: start.x, y: first }, { x: riser, y: first }, { x: riser, y: channel });
  } else {
    path.push({ x: start.x, y: channel });
  }
  path.push({ x: end.x, y: channel }, end);
  return simplify(path);
}

type Segment = [Point, Point];

const segments = (path: readonly Point[]): Segment[] =>
  path.slice(1).map((point, index) => [path[index] as Point, point]);

function crosses([a, b]: Segment, [c, d]: Segment): boolean {
  const flat = a.y === b.y;
  if (flat === (c.y === d.y)) return false;
  const [h1, h2, v1, v2] = flat ? [a, b, c, d] : [c, d, a, b];
  return (
    v1.x > Math.min(h1.x, h2.x) &&
    v1.x < Math.max(h1.x, h2.x) &&
    h1.y > Math.min(v1.y, v2.y) &&
    h1.y < Math.max(v1.y, v2.y)
  );
}

export function crossings(a: readonly Point[], b: readonly Point[]): number {
  const other = segments(b);
  return segments(a).reduce(
    (total, segment) => total + other.filter((next) => crosses(segment, next)).length,
    0,
  );
}

const length = (path: readonly Point[]) =>
  segments(path).reduce((sum, [a, b]) => sum + Math.abs(b.x - a.x) + Math.abs(b.y - a.y), 0);

type Area = { left: number; top: number; right: number; bottom: number };
type Drawn = { points: Point[]; bounds: Area; count: number };
type Candidate = { points: Point[]; edges: string[] };

function around(rects: readonly Box[]): Area {
  return {
    left: Math.min(...rects.map((box) => box.x)),
    top: Math.min(...rects.map((box) => box.y)),
    right: Math.max(...rects.map((box) => box.x + box.width)),
    bottom: Math.max(...rects.map(bottom)),
  };
}

const union = (a: Area, b: Area): Area => ({
  left: Math.min(a.left, b.left),
  top: Math.min(a.top, b.top),
  right: Math.max(a.right, b.right),
  bottom: Math.max(a.bottom, b.bottom),
});

const boundsOf = (path: readonly Point[]): Area => ({
  left: Math.min(...path.map((point) => point.x)),
  top: Math.min(...path.map((point) => point.y)),
  right: Math.max(...path.map((point) => point.x)),
  bottom: Math.max(...path.map((point) => point.y)),
});

const meets = (a: Area, b: Area) =>
  a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

export function cardsCrossed(path: readonly Point[], boxes: readonly Box[]): number {
  const bounds = boundsOf(path);
  const runs = segments(path);
  return boxes.filter((box) => {
    const right = box.x + box.width;
    const low = bottom(box);
    if (box.x >= bounds.right || right <= bounds.left) return false;
    if (box.y >= bounds.bottom || low <= bounds.top) return false;
    return runs.some(
      ([a, b]) =>
        Math.max(a.x, b.x) > box.x &&
        Math.min(a.x, b.x) < right &&
        Math.max(a.y, b.y) > box.y &&
        Math.min(a.y, b.y) < low,
    );
  }).length;
}

function outside(item: Plan, from: Area, to: Area, rail: number): Point[] {
  const { start, end } = item;
  const first = start.y + (item.exit === "bottom" ? CLEAR - 8 : 8 - CLEAR);
  const nearer = (area: Area, x: number) =>
    x - area.left < area.right - x ? area.left - EDGE : area.right + EDGE;
  const leave = nearer(from, start.x);
  const arrive = nearer(to, end.x);
  return simplify([
    start,
    { x: start.x, y: first },
    { x: leave, y: first },
    { x: leave, y: rail },
    { x: arrive, y: rail },
    { x: arrive, y: item.channel },
    { x: end.x, y: item.channel },
    end,
  ]);
}

function* candidates(
  item: Plan,
  lane: number,
  riserLane: number,
  areas: ReadonlyMap<string, Area>,
  canvas: Area,
  taken: ReadonlyMap<string, ReadonlyMap<string, number>>,
): Generator<Candidate> {
  yield { points: points(item, lane, riserLane), edges: [] };
  const { from, to } = item;
  for (const riser of [
    to.x - CLEAR,
    to.x + to.width + CLEAR,
    from.x - CLEAR,
    from.x + from.width + CLEAR,
  ]) {
    yield { points: points({ ...item, riser }, lane, 0), edges: [] };
  }
  const source = areas.get(from.group ?? "") ?? canvas;
  const target = areas.get(to.group ?? "") ?? canvas;
  const frame = union(source, target);
  for (const [side, x, way] of [
    ["left", frame.left, -1],
    ["right", frame.right, 1],
  ] as const) {
    const edge = `${side} ${x}`;
    const used = taken.get(edge);
    const slot = used?.get(item.cable.source) ?? (used?.size ?? 0) % EDGE_LANES;
    const riser = x + way * (EDGE + slot * LANE);
    yield { points: points({ ...item, riser }, lane, 0), edges: [edge] };
  }
  if (from.group === to.group) return;
  for (const rail of [canvas.top - RAIL, canvas.bottom + RAIL]) {
    yield { points: outside(item, source, target, rail), edges: [] };
  }
}

export function routeCables(
  boxes: ReadonlyMap<string, Box>,
  cables: readonly Cable[],
): Map<string, Route> {
  const routes = new Map<string, Route>();
  const plans = plan(cables, boxes);
  if (plans.length === 0) return routes;
  const cards = [...boxes.values()];
  const canvas = around(cards);
  const grouped = new Map<string, Box[]>();
  for (const box of cards) {
    const list = grouped.get(box.group ?? "") ?? [];
    list.push(box);
    grouped.set(box.group ?? "", list);
  }
  const areas = new Map([...grouped].map(([group, list]) => [group, around(list)]));
  const channelLanes = lanes(plans, (item) => item.channel);
  const riserLanes = lanes(plans, (item) => item.riser);
  const direct = new Map(
    plans.map((item) => [
      item,
      length(points(item, channelLanes.get(item) ?? 0, riserLanes.get(item) ?? 0)),
    ]),
  );
  plans.sort(
    (a, b) =>
      a.cable.rank - b.cable.rank ||
      (direct.get(a) ?? 0) - (direct.get(b) ?? 0) ||
      a.cable.id.localeCompare(b.cable.id),
  );
  const drawn: Drawn[] = [];
  const taken = new Map<string, Map<string, number>>();
  for (const item of plans) {
    let best: (Candidate & { bounds: Area; hits: number[]; score: number }) | undefined;
    for (const next of candidates(
      item,
      channelLanes.get(item) ?? 0,
      riserLanes.get(item) ?? 0,
      areas,
      canvas,
      taken,
    )) {
      const bounds = boundsOf(next.points);
      const hits = drawn.map((other) =>
        meets(bounds, other.bounds) ? crossings(next.points, other.points) : 0,
      );
      const total = hits.reduce((sum, hit) => sum + hit, 0);
      const excess = drawn.reduce(
        (sum, other, index) =>
          sum +
          Math.max(0, other.count + (hits[index] ?? 0) - MAX_CROSSINGS) -
          Math.max(0, other.count - MAX_CROSSINGS),
        Math.max(0, total - MAX_CROSSINGS),
      );
      const through = cardsCrossed(next.points, cards);
      const score =
        through * THROUGH_COST +
        Math.max(0, through - CARD_LIMIT) * OVER_LIMIT_COST +
        excess * EXCESS_COST +
        total +
        length(next.points) / 100_000;
      if (!best || score < best.score) best = { ...next, bounds, hits, score };
      if (through === 0 && excess === 0) break;
    }
    if (!best) continue;
    const { hits } = best;
    drawn.forEach((other, index) => {
      other.count += hits[index] ?? 0;
    });
    drawn.push({
      points: best.points,
      bounds: best.bounds,
      count: hits.reduce((sum, hit) => sum + hit, 0),
    });
    for (const edge of best.edges) {
      const used = taken.get(edge) ?? new Map<string, number>();
      if (!used.has(item.cable.source)) used.set(item.cable.source, used.size % EDGE_LANES);
      taken.set(edge, used);
    }
    routes.set(item.cable.id, { points: best.points });
  }
  return routes;
}

export function cablePath(path: readonly Point[], radius = 30): string {
  const at = (p: Point) => `${Math.round(p.x * 10) / 10} ${Math.round(p.y * 10) / 10}`;
  const toward = (from: Point, to: Point, distance: number): Point => {
    const span = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    const k = Math.min(distance, span / 2) / span;
    return { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
  };
  let pen = path[0] ?? { x: 0, y: 0 };
  let drawn = `M ${at(pen)}`;
  const run = (to: Point) => {
    const reach = Math.abs(to.x - pen.x);
    const dip = pen.y === to.y && reach > 80 ? Math.min(8, reach / 45) : 0;
    drawn +=
      dip > 0
        ? ` Q ${at({ x: (pen.x + to.x) / 2, y: pen.y + 2 * dip })} ${at(to)}`
        : ` L ${at(to)}`;
    pen = to;
  };
  for (let index = 1; index < path.length; index++) {
    const point = path[index] as Point;
    const next = path[index + 1];
    if (!next) {
      run(point);
      continue;
    }
    run(toward(point, path[index - 1] as Point, radius));
    pen = toward(point, next, radius);
    drawn += ` Q ${at(point)} ${at(pen)}`;
  }
  return drawn;
}
