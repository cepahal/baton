import type { GraphAgents, ProjectGraph } from "@baton/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openOsPath } from "../../lib/paths.js";
import { hash, type Layout, layoutGraph, type Placed } from "./layout.js";
import { nextSpider } from "./spider-focus.js";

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

/** A short bridge between file visits observed by the live agent poll. */
const WALK_MS = 620;

type View = { x: number; y: number; k: number };
type Hover = { node: Placed; sx: number; sy: number };
type FileIndex = { cellSize: number; cells: Map<string, Placed[]> };
type AgentMotion = { from: Placed; to: Placed; startedAt: number; duration: number };

export function FileGraph({ graph, agents }: { graph: ProjectGraph; agents: Agent[] }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(() => layoutGraph(graph), [graph]);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const [hover, setHover] = useState<Hover>();
  const hoverRef = useRef<Placed | undefined>(undefined);
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const motionsRef = useRef(new Map<string, AgentMotion>());
  // Tab centres a spider: the latest positions drawn, the one followed, and the glide target.
  const crawlRef = useRef<Crawl[]>([]);
  const followedRef = useRef<string | undefined>(undefined);
  const glideRef = useRef<{ x: number; y: number } | undefined>(undefined);

  // Path → node, for agents' visits (a folder visit lands on the folder's centre).
  const byPath = useMemo(() => {
    const map = new Map<string, Placed>();
    for (const p of layout.placed.values()) {
      if (p.node.kind === "file" || p.node.kind === "folder") map.set(fold(p.node.path), p);
    }
    return map;
  }, [layout]);
  const fileIndex = useMemo(() => indexFiles(layout), [layout]);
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
      glideRef.current = undefined;
      followedRef.current = undefined;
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
      glideRef.current = undefined;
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
    const doubleClick = (e: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const v = view.current;
      const x = (e.clientX - rect.left - v.x) / v.k;
      const y = (e.clientY - rect.top - v.y) / v.k;
      const hit = pick(layout, x, y, v.k);
      if (!hit) {
        fit();
        return;
      }
      void openOsPath(resolveNodePath(graph.root, hit.node.path));
    };
    canvas.addEventListener("dblclick", doubleClick);
    return () => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("dblclick", doubleClick);
    };
  }, [layout, fit, graph.root]);

  // Tab centres the spider nearest the middle of the view; each further Tab
  // moves on to the next active spider (Shift+Tab goes back).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.ctrlKey || e.altKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const v = view.current;
      const centre = {
        x: (canvas.clientWidth / 2 - v.x) / v.k,
        y: (canvas.clientHeight / 2 - v.y) / v.k,
      };
      const spiders = crawlRef.current.map((c) => ({ id: c.agent.id, x: c.x, y: c.y }));
      const next = nextSpider(spiders, centre, followedRef.current, e.shiftKey);
      if (!next) return;
      e.preventDefault();
      followedRef.current = next.id;
      glideRef.current = { x: next.x, y: next.y };
      if (v.k < 1) zoomBy(v, canvas, 1 / v.k);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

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
      const crawl = agentPositions(agentsRef.current, byPath, now, fileIndex, motionsRef.current);
      crawlRef.current = crawl;
      const glide = glideRef.current;
      if (glide) {
        // Ease the view towards the Tab-selected spider, keeping it centred while it walks.
        const followed = crawl.find((c) => c.agent.id === followedRef.current);
        if (followed) glideRef.current = { x: followed.x, y: followed.y };
        const target = glideRef.current ?? glide;
        const tx = w / 2 - target.x * v.k;
        const ty = h / 2 - target.y * v.k;
        v.x += (tx - v.x) * 0.18;
        v.y += (ty - v.y) * 0.18;
        ctx.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y);
      }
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
        drawSpider(ctx, c, AGENT[i % AGENT.length] ?? "#7fdcf0", t);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [layout, graph, byPath, neighbours, fileIndex]);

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
        <button type="button" title="Fit the whole project" onClick={fit}>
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

function resolveNodePath(root: string, path: string): string {
  const source = path.split("#L", 1)[0] ?? path;
  if (/^(?:[a-z]:[\\/]|\\\\|\/)/i.test(source)) return source;
  const separator = root.includes("\\") ? "\\" : "/";
  const base = root.replace(/[\\/]+$/, "");
  return source ? `${base}${separator}${source.replace(/[\\/]/g, separator)}` : base;
}

function indexFiles(layout: Layout): FileIndex {
  const cellSize = 96;
  const cells = new Map<string, Placed[]>();
  for (const p of layout.placed.values()) {
    if (p.node.kind !== "file") continue;
    const x = Math.floor(p.x / cellSize);
    const y = Math.floor(p.y / cellSize);
    const key = `${x},${y}`;
    const list = cells.get(key) ?? [];
    list.push(p);
    cells.set(key, list);
  }
  return { cellSize, cells };
}

function nearbyFiles(index: FileIndex, x: number, y: number): Placed[] {
  const cx = Math.floor(x / index.cellSize);
  const cy = Math.floor(y / index.cellSize);
  const candidates: { node: Placed; distance: number }[] = [];
  for (let gx = cx - 2; gx <= cx + 2; gx++) {
    for (let gy = cy - 2; gy <= cy + 2; gy++) {
      for (const node of index.cells.get(`${gx},${gy}`) ?? []) {
        const distance = Math.hypot(node.x - x, node.y - y);
        if (distance > 160 || distance < node.r + 8) continue;
        candidates.push({ node, distance });
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates.slice(0, 16).map((candidate) => candidate.node);
}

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
    ctx.strokeStyle = withAlpha(color, 0.12);
    ctx.lineWidth = 5 / k;
    ctx.stroke();
    ctx.strokeStyle = withAlpha(color, 0.62);
    ctx.lineWidth = 1.2 / k;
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
    const ux = dx / d;
    const uy = dy / d;
    // Start and end at each file's rim. The nodes stay legible when many links meet.
    const start = { x: a.x + ux * (a.r + 1 / k), y: a.y + uy * (a.r + 1 / k) };
    const end = { x: b.x - ux * (b.r + 1 / k), y: b.y - uy * (b.r + 1 / k) };
    if (Math.hypot(end.x - start.x, end.y - start.y) < 2 / k) continue;
    // Bow each link sideways so parallel links fan out instead of stacking.
    const bow = 0.18 + (hash(l.source + l.target) % 1) * 0.12;
    const cx = (start.x + end.x) / 2 - dy * bow;
    const cy = (start.y + end.y) / 2 + dx * bow;
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.quadraticCurveTo(cx, cy, end.x, end.y);
    const alpha = lit ? 0.95 : Math.min(0.55, 0.12 + l.weight * 0.04);
    ctx.strokeStyle = `rgba(${LINK[l.kind]}, ${alpha})`;
    ctx.lineWidth = (lit ? 2.2 : Math.min(2.4, 0.6 + Math.log2(1 + l.weight) * 0.35)) / k;
    ctx.stroke();
    if (lit) {
      // A pulse travelling along a focused link, source to target.
      const s = (((t / 1400 + (hash(l.target) % 1)) % 1) + 1) % 1;
      const px = (1 - s) ** 2 * start.x + 2 * (1 - s) * s * cx + s * s * end.x;
      const py = (1 - s) ** 2 * start.y + 2 * (1 - s) * s * cy + s * s * end.y;
      ctx.fillStyle = `rgba(${LINK[l.kind]}, 1)`;
      ctx.beginPath();
      ctx.arc(px, py, 2.6 / k, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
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
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r + 1.5 / k, 0, Math.PI * 2);
      ctx.fillStyle = withAlpha(color, 0.13);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fillStyle = withAlpha(color, 0.78);
      ctx.fill();
      ctx.strokeStyle = "rgba(245,248,255,0.78)";
      ctx.lineWidth = 0.8 / k;
      ctx.stroke();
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
      ctx.fillStyle = "#211c2d";
      ctx.fill();
      ctx.strokeStyle = "#b48cff";
      ctx.lineWidth = 1.6 / k;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(1 / k, s * 0.16), 0, Math.PI * 2);
      ctx.fillStyle = "rgba(225,207,255,0.82)";
      ctx.fill();
      if (k > 0.9) label(ctx, p.node.label, p.x, p.y + s + 9 / k, k, "#c9b3ff", 9);
      continue;
    }
    const stopped = state.stopped.has(p.id);
    const intended = state.intended.has(p.id);
    const visited = state.trail.get(p.id) ?? 0;
    const dim = state.focus && p.id !== state.focus && !state.near?.has(p.id);
    let fill = mix("#12151c", color, 0.2);
    if (visited > 0) fill = mix(fill, "#822f34", visited * 0.82);
    if (intended) fill = ORANGE;
    if (stopped) fill = RED;
    ctx.globalAlpha = dim ? 0.35 : 1;
    if (stopped || intended) {
      const pulse = 0.5 + 0.5 * Math.sin(state.t / 260);
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r + (6 + pulse * 6) / k, 0, Math.PI * 2);
      ctx.fillStyle = withAlpha(stopped ? RED : ORANGE, 0.16 + pulse * 0.12);
      ctx.fill();
    }
    // A small colored aura and bright rim give each file a jewel-like point without
    // sacrificing the graph's dark, high-contrast backdrop.
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r + 2.6 / k, 0, Math.PI * 2);
    ctx.fillStyle = withAlpha(stopped ? RED : intended ? ORANGE : color, 0.1);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = (p.id === state.focus ? 2.6 : 1.5) / k;
    ctx.strokeStyle = stopped || intended ? "#fff1df" : withAlpha(color, 0.95);
    ctx.stroke();
    if (p.r * k > 9) {
      ctx.beginPath();
      ctx.arc(p.x - p.r * 0.28, p.y - p.r * 0.28, Math.max(1 / k, p.r * 0.1), 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255,255,255,0.55)";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * 0.67, -2.8, -0.45);
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = 0.8 / k;
      ctx.stroke();
    }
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
  contacts: Placed[];
  walking: boolean;
};

/** Move only when the live agent snapshot reports a different latest file. */
function agentPositions(
  agents: Agent[],
  byPath: Map<string, Placed>,
  now: number,
  fileIndex: FileIndex,
  motions: Map<string, AgentMotion>,
): Crawl[] {
  const out: Crawl[] = [];
  const active = new Set<string>();
  for (const agent of agents) {
    active.add(agent.id);
    const route: Placed[] = [];
    for (const path of agent.visits.slice(-14)) {
      const node = lookup(byPath, path);
      if (node && route.at(-1) !== node) route.push(node);
    }
    const intends = agent.intends.flatMap((p) => {
      const node = lookup(byPath, p);
      return node ? [node] : [];
    });
    const latestPath = agent.visits.at(-1) ?? agent.intends[0];
    if (latestPath === undefined) continue;
    const destination = lookup(byPath, latestPath);
    if (!destination) continue;

    let motion = motions.get(agent.id);
    if (!motion) {
      motion = { from: destination, to: destination, startedAt: now, duration: 0 };
    } else if (motion.to.id !== destination.id) {
      const progress = motion.duration
        ? Math.max(0, Math.min(1, (now - motion.startedAt) / motion.duration))
        : 1;
      const eased = ease(progress);
      const current = {
        ...motion.to,
        x: motion.from.x + (motion.to.x - motion.from.x) * eased,
        y: motion.from.y + (motion.to.y - motion.from.y) * eased,
      };
      motion = { from: current, to: destination, startedAt: now, duration: WALK_MS };
    }
    motions.set(agent.id, motion);

    const progress = motion.duration
      ? Math.max(0, Math.min(1, (now - motion.startedAt) / motion.duration))
      : 1;
    const eased = ease(progress);
    const walking = progress < 1;
    const x = motion.from.x + (motion.to.x - motion.from.x) * eased;
    const y = motion.from.y + (motion.to.y - motion.from.y) * eased;
    const heading = Math.atan2(motion.to.y - motion.from.y, motion.to.x - motion.from.x);
    out.push({
      agent,
      x,
      y,
      heading,
      stoppedOn: walking ? undefined : destination,
      trail: route,
      intends,
      contacts: nearbyFiles(fileIndex, x, y),
      walking,
    });
  }
  for (const id of motions.keys()) if (!active.has(id)) motions.delete(id);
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

/** A simple rectangular crawler; bent line legs reach nearby files. */
function drawSpider(ctx: CanvasRenderingContext2D, c: Crawl, accent: string, t: number) {
  const white = "#eafaff";
  const rotation = c.heading + Math.PI / 2;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const contacts = c.contacts.map((node) => {
    const dx = node.x - c.x;
    const dy = node.y - c.y;
    return { node, x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
  });
  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.rotate(rotation);
  ctx.lineCap = "butt";
  ctx.lineJoin = "miter";
  let legIndex = 0;
  const used = new Set<string>();
  for (let side = -1; side <= 1; side += 2) {
    for (let i = 0; i < 4; i++) {
      const rootX = side * 4;
      const rootY = -16 + i * 10.7;
      const step = c.walking ? Math.sin(t / 72 + i * 1.6 + (side > 0 ? Math.PI : 0)) * 3 : 0;
      const defaultJointX = side * 22;
      const defaultJointY = rootY + (i - 1.5) * 7 + step;
      const defaultFootX = side * 40;
      const defaultFootY = rootY + (i - 1.5) * 13 + step * 1.4;
      const desired = Math.atan2(defaultFootY - rootY, defaultFootX - rootX);
      let target: (typeof contacts)[number] | undefined;
      let bestScore = Infinity;
      for (const candidate of contacts) {
        if (used.has(candidate.node.id)) continue;
        const dx = candidate.x - rootX;
        const dy = candidate.y - rootY;
        const distance = Math.hypot(dx, dy);
        if (distance < candidate.node.r + 10 || distance > 160) continue;
        const angle = Math.atan2(dy, dx);
        const difference = Math.abs(
          Math.atan2(Math.sin(angle - desired), Math.cos(angle - desired)),
        );
        if (difference > 0.9) continue;
        const score = difference * 70 + distance * 0.04;
        if (score < bestScore) {
          target = candidate;
          bestScore = score;
        }
      }
      let footX = defaultFootX;
      let footY = defaultFootY;
      let jointX = defaultJointX;
      let jointY = defaultJointY;
      if (target) {
        used.add(target.node.id);
        const dx = target.x - rootX;
        const dy = target.y - rootY;
        const distance = Math.hypot(dx, dy);
        const ux = dx / distance;
        const uy = dy / distance;
        const reach = Math.max(0, distance - target.node.r - 0.5);
        const sway = c.walking ? Math.sin(t / 85 + legIndex * 1.8) * 1.8 : 0;
        footX = rootX + ux * reach - uy * sway;
        footY = rootY + uy * reach + ux * sway;
        const jointDistance = Math.min(28, reach * 0.52);
        jointX = rootX + ux * jointDistance - uy * 2;
        jointY = rootY + uy * jointDistance + ux * 2;
      }
      ctx.beginPath();
      ctx.moveTo(rootX, rootY);
      ctx.lineTo(jointX, jointY);
      ctx.lineTo(footX, footY);
      ctx.strokeStyle = white;
      ctx.lineWidth = 1.5;
      if (c.agent.isolated) ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
      legIndex++;
    }
  }

  // Plain rectangular body and a single circular mark near the front.
  ctx.strokeStyle = white;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(-4, -20, 8, 40);
  ctx.beginPath();
  ctx.arc(0, -15, 2.5, 0, Math.PI * 2);
  ctx.fillStyle = white;
  ctx.fill();
  ctx.restore();

  // A square tag keeps agents distinguishable while the spider stays pale cyan-white.
  const name = c.agent.label.length > 34 ? `${c.agent.label.slice(0, 32)}…` : c.agent.label;
  ctx.font = `600 11px "Segoe UI", system-ui, sans-serif`;
  const w = ctx.measureText(name).width + 12;
  const y = c.y - 42;
  ctx.fillStyle = "rgba(16,20,24,0.94)";
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.rect(c.x - w / 2, y - 9, w, 18);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = white;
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
