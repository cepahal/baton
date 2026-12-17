import type { GraphAgents, ProjectGraph } from "@baton/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hash, type Layout, layoutGraph, type Placed } from "./layout.js";

type Agent = GraphAgents["agents"][number];

/** Cluster colours, one per top-level folder (the reference map's hull strokes). */
const GROUPS = [
  "#5fb8d9",
  "#4cc77a",
  "#d98a3d",
  "#b35fa8",
  "#7f7fe0",
  "#3fa89a",
  "#c9604f",
  "#a3a34a",
  "#5f8fd9",
  "#d95f7f",
];
const LINK = { imports: "76, 199, 122", calls: "95, 184, 217", references: "179, 95, 168" };
const RED = "#ef4b4b";
const ORANGE = "#ff8a2b";
const AGENT = ["#7fdcf0", "#b9f27c", "#f0a8ff", "#ffd36e", "#8fb4ff"];

/** How long a crawling agent sits on a node, and how long it takes to walk to the next. */
const STOP_MS = 1700;
const WALK_MS = 1100;

type View = { x: number; y: number; k: number };
type Hover = { node: Placed; sx: number; sy: number };

export function FileGraph({ graph, agents }: { graph: ProjectGraph; agents: Agent[] }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(() => layoutGraph(graph), [graph]);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const [hover, setHover] = useState<Hover>();
  const hoverRef = useRef<Placed | undefined>(undefined);
  const agentsRef = useRef(agents);
  agentsRef.current = agents;

  // Path → node, for agents' visits (a folder visit lands on the folder's centre).
  const byPath = useMemo(() => {
    const map = new Map<string, Placed>();
    for (const p of layout.placed.values()) {
      if (p.node.kind === "file" || p.node.kind === "folder") map.set(fold(p.node.path), p);
    }
    return map;
  }, [layout]);
  const neighbours = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const l of graph.links) {
      (map.get(l.source) ?? map.set(l.source, new Set()).get(l.source))?.add(l.target);
      (map.get(l.target) ?? map.set(l.target, new Set()).get(l.target))?.add(l.source);
    }
    return map;
  }, [graph]);

  const fit = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { minX, minY, maxX, maxY } = layout.bounds;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const k = Math.min(w / (maxX - minX + 120), h / (maxY - minY + 120), 3);
    view.current = { k, x: w / 2 - ((minX + maxX) / 2) * k, y: h / 2 - ((minY + maxY) / 2) * k };
  }, [layout]);

  useEffect(() => {
    fit();
  }, [fit]);

  // Pan by dragging, zoom with the wheel around the pointer.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let drag: { x: number; y: number; vx: number; vy: number } | undefined;
    const down = (e: PointerEvent) => {
      drag = { x: e.clientX, y: e.clientY, vx: view.current.x, vy: view.current.y };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add("is-dragging");
    };
    const move = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (drag) {
        view.current.x = drag.vx + e.clientX - drag.x;
        view.current.y = drag.vy + e.clientY - drag.y;
        return;
      }
      const v = view.current;
      const wx = (e.clientX - rect.left - v.x) / v.k;
      const wy = (e.clientY - rect.top - v.y) / v.k;
      const hit = pick(layout, wx, wy, v.k);
      hoverRef.current = hit;
      setHover(
        hit ? { node: hit, sx: e.clientX - rect.left, sy: e.clientY - rect.top } : undefined,
      );
    };
    const up = (e: PointerEvent) => {
      drag = undefined;
      canvas.releasePointerCapture(e.pointerId);
      canvas.classList.remove("is-dragging");
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const v = view.current;
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const k = Math.min(12, Math.max(0.05, v.k * Math.exp(-e.deltaY * 0.0015)));
      v.x = mx - ((mx - v.x) / v.k) * k;
      v.y = my - ((my - v.y) / v.k) * k;
      v.k = k;
    };
    const leave = () => {
      hoverRef.current = undefined;
      setHover(undefined);
    };
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointerleave", leave);
    canvas.addEventListener("wheel", wheel, { passive: false });
    canvas.addEventListener("dblclick", fit);
    return () => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("dblclick", fit);
    };
  }, [layout, fit]);

  // The render loop: hulls, links, nodes, then the crawling agents on top.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let frame = 0;
    const start = performance.now();
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      drawGrid(ctx, w, h, view.current);
      const v = view.current;
      ctx.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y);
      const t = now - start;
      const crawl = agentPositions(agentsRef.current, byPath, t);
      const stopped = new Set<string>();
      const intended = new Set<string>();
      const trail = new Map<string, number>();
      for (const c of crawl) {
        if (c.stoppedOn) stopped.add(c.stoppedOn.id);
        for (const p of c.intends) intended.add(p.id);
        for (const [i, p] of c.trail.entries()) {
          trail.set(p.id, Math.max(trail.get(p.id) ?? 0, (i + 1) / c.trail.length));
        }
      }
      const focus = hoverRef.current;
      const near = focus ? neighbours.get(focus.id) : undefined;
      drawHulls(ctx, layout, v.k);
      drawLinks(ctx, graph, layout, v.k, focus?.id, t);
      drawNodes(ctx, layout, v.k, { stopped, intended, trail, focus: focus?.id, near, t });
      for (const [i, c] of crawl.entries())
        drawSpider(ctx, c, AGENT[i % AGENT.length] ?? "#7fdcf0", v.k, t);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [layout, graph, byPath, neighbours]);

  const agentsOn = hover
    ? agents.filter(
        (a) =>
          a.visits.some((p) => fold(p) === fold(hover.node.node.path)) ||
          a.intends.some((p) => fold(p) === fold(hover.node.node.path)),
      )
    : [];
  return (
    <div className="file-graph" ref={wrapRef}>
      <canvas ref={canvasRef} className="file-graph-canvas" aria-label="Project map" />
      <div className="file-graph-controls">
        <button type="button" onClick={() => zoomBy(view.current, canvasRef.current, 1.3)}>
          +
        </button>
        <button type="button" onClick={() => zoomBy(view.current, canvasRef.current, 1 / 1.3)}>
          −
        </button>
        <button type="button" title="Fit the whole project (or double-click the map)" onClick={fit}>
          ⤢
        </button>
      </div>
      {hover && (
        <div className="file-graph-tip" style={{ left: hover.sx + 14, top: hover.sy + 12 }}>
          <span className={`file-graph-kind is-${hover.node.node.kind}`}>
            {hover.node.node.kind}
          </span>
          <strong>{hover.node.node.label}</strong>
          <code>{hover.node.node.path || graph.root}</code>
          {hover.node.node.kind === "file" && hover.node.degree > 0 && (
            <span>{hover.node.degree} code links</span>
          )}
          {agentsOn.map((a) => (
            <span key={a.id} className="file-graph-tip-agent">
              {a.intends.some((p) => fold(p) === fold(hover.node.node.path))
                ? "✎ changing · "
                : "👁 read by · "}
              {a.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const fold = (p: string) => p.toLowerCase();

function zoomBy(v: View, canvas: HTMLCanvasElement | null, f: number) {
  if (!canvas) return;
  const mx = canvas.clientWidth / 2;
  const my = canvas.clientHeight / 2;
  const k = Math.min(12, Math.max(0.05, v.k * f));
  v.x = mx - ((mx - v.x) / v.k) * k;
  v.y = my - ((my - v.y) / v.k) * k;
  v.k = k;
}

function pick(layout: Layout, x: number, y: number, k: number): Placed | undefined {
  let best: Placed | undefined;
  let bestD = Infinity;
  for (const p of layout.placed.values()) {
    if (p.node.kind === "folder") continue;
    if (p.node.kind === "symbol" && k < 1.4) continue;
    const d = Math.hypot(p.x - x, p.y - y);
    const reach = Math.max(p.r, 5 / k);
    if (d < reach && d < bestD) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

function drawGrid(ctx: CanvasRenderingContext2D, w: number, h: number, v: View) {
  const step = 40 * v.k;
  if (step < 8) return;
  ctx.fillStyle = "rgba(255,255,255,0.045)";
  const ox = ((v.x % step) + step) % step;
  const oy = ((v.y % step) + step) % step;
  for (let x = ox; x < w; x += step)
    for (let y = oy; y < h; y += step) ctx.fillRect(x, y, 1.2, 1.2);
}

function drawHulls(ctx: CanvasRenderingContext2D, layout: Layout, k: number) {
  for (const hull of layout.hulls) {
    const color = GROUPS[hull.group % GROUPS.length] ?? "#5fb8d9";
    const pts = hull.points;
    if (pts.length < 3) continue;
    ctx.beginPath();
    for (const [i, [x, y]] of pts.entries()) {
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = withAlpha(color, Math.max(0.025, 0.07 - hull.depth * 0.012));
    ctx.fill();
    ctx.strokeStyle = withAlpha(color, 0.45);
    ctx.lineWidth = 1.4 / k;
    ctx.stroke();
    // Label at the hull's top-left edge, like the reference map.
    const top = pts.reduce((a, b) => (b[1] < a[1] ? b : a));
    const size = Math.max(9, 14 - hull.depth) / k;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const [x] of pts) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
    }
    // Only label hulls wide enough on screen to own their label.
    if (size * k < 7 || (maxX - minX) * k < 70) continue;
    ctx.font = `600 ${size}px "Cascadia Code", Consolas, monospace`;
    ctx.fillStyle = withAlpha(color, 0.95);
    ctx.textBaseline = "bottom";
    ctx.fillText(hull.path, top[0] - ctx.measureText(hull.path).width / 3, top[1] - 4 / k);
  }
}

function drawLinks(
  ctx: CanvasRenderingContext2D,
  graph: ProjectGraph,
  layout: Layout,
  k: number,
  focus: string | undefined,
  t: number,
) {
  ctx.lineCap = "round";
  for (const l of graph.links) {
    const a = layout.placed.get(l.source);
    const b = layout.placed.get(l.target);
    if (!a || !b) continue;
    const lit = focus !== undefined && (l.source === focus || l.target === focus);
    if (focus && !lit && k > 0.2) ctx.globalAlpha = 0.25;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.hypot(dx, dy) || 1;
    // Bow each link sideways so parallel links fan out instead of stacking.
    const bow = 0.18 + (hash(l.source + l.target) % 1) * 0.12;
    const cx = (a.x + b.x) / 2 - dy * bow;
    const cy = (a.y + b.y) / 2 + dx * bow;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo(cx, cy, b.x, b.y);
    const alpha = lit ? 0.95 : Math.min(0.55, 0.12 + l.weight * 0.04);
    ctx.strokeStyle = `rgba(${LINK[l.kind]}, ${alpha})`;
    ctx.lineWidth = (lit ? 2.2 : Math.min(2.4, 0.6 + Math.log2(1 + l.weight) * 0.35)) / k;
    ctx.stroke();
    if (lit) {
      // A pulse travelling along a focused link, source to target.
      const s = (((t / 1400 + (hash(l.target) % 1)) % 1) + 1) % 1;
      const px = (1 - s) ** 2 * a.x + 2 * (1 - s) * s * cx + s * s * b.x;
      const py = (1 - s) ** 2 * a.y + 2 * (1 - s) * s * cy + s * s * b.y;
      ctx.fillStyle = `rgba(${LINK[l.kind]}, 1)`;
      ctx.beginPath();
      ctx.arc(px, py, 2.6 / k, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    void d;
  }
}

function drawNodes(
  ctx: CanvasRenderingContext2D,
  layout: Layout,
  k: number,
  state: {
    stopped: Set<string>;
    intended: Set<string>;
    trail: Map<string, number>;
    focus: string | undefined;
    near: Set<string> | undefined;
    t: number;
  },
) {
  const showSymbols = k > 0.55;
  for (const p of layout.placed.values()) {
    const kind = p.node.kind;
    if (kind === "folder") {
      // An agent sitting on a whole folder (a folder-wide claim or a search there).
      if (!state.stopped.has(p.id)) continue;
      const pulse = 0.5 + 0.5 * Math.sin(state.t / 260);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 14 / k + (pulse * 4) / k, 0, Math.PI * 2);
      ctx.strokeStyle = RED;
      ctx.lineWidth = 3 / k;
      ctx.setLineDash([6 / k, 4 / k]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = withAlpha(RED, 0.25);
      ctx.fill();
      continue;
    }
    const color = GROUPS[p.group % GROUPS.length] ?? "#5fb8d9";
    if (kind === "symbol") {
      if (!showSymbols) continue;
      ctx.fillStyle = withAlpha(color, 0.55);
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    if (kind === "note") {
      // Keegan notes: violet diamonds.
      const s = p.r;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - s);
      ctx.lineTo(p.x + s, p.y);
      ctx.lineTo(p.x, p.y + s);
      ctx.lineTo(p.x - s, p.y);
      ctx.closePath();
      ctx.fillStyle = "#3a2d52";
      ctx.fill();
      ctx.strokeStyle = "#b48cff";
      ctx.lineWidth = 1.4 / k;
      ctx.stroke();
      if (k > 0.9) label(ctx, p.node.label, p.x, p.y + s + 9 / k, k, "#c9b3ff", 9);
      continue;
    }
    const stopped = state.stopped.has(p.id);
    const intended = state.intended.has(p.id);
    const visited = state.trail.get(p.id) ?? 0;
    const dim = state.focus && p.id !== state.focus && !state.near?.has(p.id);
    let fill = "#2b2730";
    if (visited > 0) fill = mix("#2b2730", "#7a2a2a", visited * 0.8);
    if (intended) fill = ORANGE;
    if (stopped) fill = RED;
    if (stopped || intended) {
      const pulse = 0.5 + 0.5 * Math.sin(state.t / 260);
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r + (6 + pulse * 6) / k, 0, Math.PI * 2);
      ctx.fillStyle = withAlpha(stopped ? RED : ORANGE, 0.16 + pulse * 0.12);
      ctx.fill();
    }
    ctx.globalAlpha = dim ? 0.35 : 1;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = (p.id === state.focus ? 3 : 2) / k;
    ctx.strokeStyle = stopped || intended ? "#ffe7cf" : color;
    ctx.stroke();
    if (p.r * k > 9 || p.id === state.focus) {
      const text = p.node.label.length > 18 ? `${p.node.label.slice(0, 15)}…` : p.node.label;
      label(ctx, text, p.x, p.y, k, "#fff", Math.min(13, Math.max(8, p.r * 0.55)));
    }
    ctx.globalAlpha = 1;
  }
}

function label(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  k: number,
  color: string,
  px: number,
) {
  const size = px / Math.max(k, 0.0001);
  if (px * 1 < 7) return;
  ctx.font = `600 ${Math.max(size, 7 / k)}px "Cascadia Code", Consolas, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 3 / k;
  ctx.strokeStyle = "rgba(10,9,10,0.85)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.textAlign = "start";
}

type Crawl = {
  agent: Agent;
  x: number;
  y: number;
  heading: number;
  stoppedOn: Placed | undefined;
  /** The last nodes it walked, oldest first. */
  trail: Placed[];
  intends: Placed[];
  walking: boolean;
};

/**
 * Where each agent's spider is at time `t`. It walks its recent visits in order, sitting on
 * each for STOP_MS (that node turns red), then loops; a quiet agent just sits on its newest.
 */
function agentPositions(agents: Agent[], byPath: Map<string, Placed>, t: number): Crawl[] {
  const out: Crawl[] = [];
  for (const agent of agents) {
    const route: Placed[] = [];
    for (const path of agent.visits.slice(-14)) {
      const node = lookup(byPath, path);
      if (node && route.at(-1) !== node) route.push(node);
    }
    const intends = agent.intends.flatMap((p) => {
      const node = lookup(byPath, p);
      return node ? [node] : [];
    });
    if (route.length === 0 && intends[0]) route.push(intends[0]);
    const first = route[0];
    if (!first) continue;
    const leg = STOP_MS + WALK_MS;
    const phase = (t + hash(agent.id) * 900) % (leg * route.length);
    const i = Math.floor(phase / leg);
    const within = phase - i * leg;
    const from = route[i] ?? first;
    const to = route[(i + 1) % route.length] ?? first;
    const walking = route.length > 1 && within > STOP_MS;
    const s = walking ? ease((within - STOP_MS) / WALK_MS) : 0;
    const x = from.x + (to.x - from.x) * s;
    const y = from.y + (to.y - from.y) * s;
    out.push({
      agent,
      x,
      y,
      heading: Math.atan2(to.y - from.y, to.x - from.x),
      stoppedOn: walking ? undefined : from,
      trail: route.slice(0, i + 1),
      intends,
      walking,
    });
  }
  return out;
}

function lookup(byPath: Map<string, Placed>, path: string): Placed | undefined {
  let p = fold(path);
  for (;;) {
    const hit = byPath.get(p);
    if (hit) return hit;
    const cut = p.lastIndexOf("/");
    if (cut < 0) return byPath.get("");
    p = p.slice(0, cut);
  }
}

const ease = (s: number) => (s < 0.5 ? 2 * s * s : 1 - (-2 * s + 2) ** 2 / 2);

/**
 * The second reference image's crawler: a small body with long tethers to everything it
 * touches (red-tipped), plus eight jointed legs that step while it walks.
 */
function drawSpider(ctx: CanvasRenderingContext2D, c: Crawl, color: string, k: number, t: number) {
  const u = 1.7 / Math.max(k, 0.3);
  // Tethers: to the nodes it means to change (orange tips) and its recent trail (red tips).
  const tethers = [
    ...c.intends.slice(0, 10).map((p) => ({ p, tip: ORANGE })),
    ...c.trail.slice(-6).map((p) => ({ p, tip: RED })),
  ];
  for (const { p, tip } of tethers) {
    const knee = {
      x: (c.x + p.x) / 2 + Math.sin(t / 700 + p.x) * 10 * u,
      y: (c.y + p.y) / 2 - 14 * u,
    };
    ctx.beginPath();
    ctx.moveTo(c.x, c.y);
    ctx.lineTo(knee.x, knee.y);
    ctx.lineTo(p.x, p.y);
    ctx.strokeStyle = withAlpha(color, 0.55);
    ctx.lineWidth = 1.4 * u;
    if (c.agent.isolated) ctx.setLineDash([5 * u, 4 * u]);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const [x, y, r] of [
      [knee.x, knee.y, 2.2],
      [p.x, p.y, 3.2],
    ] as const) {
      ctx.beginPath();
      ctx.arc(x, y, r * u, 0, Math.PI * 2);
      ctx.fillStyle = tip;
      ctx.fill();
    }
  }
  // Legs: four a side, femur then tibia, stepping in alternation while walking.
  const size = 16 * u;
  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.rotate(c.heading + Math.PI / 2);
  for (let side = -1; side <= 1; side += 2) {
    for (let i = 0; i < 4; i++) {
      const base = (-0.9 + i * 0.6) * side;
      const step = c.walking
        ? Math.sin(t / 90 + i * 1.7 + (side > 0 ? Math.PI : 0)) * 0.28
        : Math.sin(t / 600 + i) * 0.05;
      const a = base + step;
      const kx = side * Math.cos(a) * size;
      const ky = Math.sin(a) * size * 0.9 - size * 0.25;
      const fx = kx + side * Math.cos(a + side * 0.9) * size * 0.9;
      const fy = ky + Math.sin(a + 0.9 * side) * size * 0.9 + size * 0.35;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(kx, ky);
      ctx.lineTo(fx, fy);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6 * u;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(fx, fy, 1.8 * u, 0, Math.PI * 2);
      ctx.fillStyle = RED;
      ctx.fill();
    }
  }
  // Body: a rounded slab with a glowing eye, like the reference.
  ctx.fillStyle = "#101418";
  ctx.strokeStyle = color;
  ctx.lineWidth = 2 * u;
  ctx.beginPath();
  ctx.roundRect(-5 * u, -9 * u, 10 * u, 18 * u, 3 * u);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, -4 * u, 2.4 * u, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
  // Name tag.
  const name = c.agent.label.length > 34 ? `${c.agent.label.slice(0, 32)}…` : c.agent.label;
  ctx.font = `600 ${11 * u}px "Segoe UI", system-ui, sans-serif`;
  const w = ctx.measureText(name).width + 12 * u;
  const y = c.y - 34 * u;
  ctx.fillStyle = "rgba(16,20,24,0.92)";
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.2 * u;
  ctx.beginPath();
  ctx.roundRect(c.x - w / 2, y - 9 * u, w, 18 * u, 9 * u);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(name, c.x, y);
  ctx.textAlign = "start";
}

function withAlpha(hex: string, a: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function mix(a: string, b: string, s: number): string {
  const p = Number.parseInt(a.slice(1), 16);
  const q = Number.parseInt(b.slice(1), 16);
  const ch = (shift: number) =>
    Math.round(((p >> shift) & 255) * (1 - s) + ((q >> shift) & 255) * s);
  return `rgb(${ch(16)}, ${ch(8)}, ${ch(0)})`;
}
