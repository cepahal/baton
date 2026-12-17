import type { ProjectGraph } from "@baton/core";

type GraphNode = ProjectGraph["nodes"][number];

export type Placed = {
  id: string;
  node: GraphNode;
  x: number;
  y: number;
  /** Drawn radius. */
  r: number;
  /** Top-level folder index: picks the cluster's colour. */
  group: number;
  depth: number;
  /** For a file: how many code links touch it. */
  degree: number;
};

export type Hull = {
  id: string;
  label: string;
  path: string;
  group: number;
  depth: number;
  points: [number, number][];
  cx: number;
  cy: number;
};

export type Layout = {
  placed: Map<string, Placed>;
  hulls: Hull[];
  /** Symbols per file, already placed on an orbit around it. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
};

type Item = { id: string; r: number; x: number; y: number; children?: Item[] };

const GAP = 9;

/**
 * Lays the project out the way the reference map does: each folder is a cluster of its files
 * and sub-folder clusters, packed tight around its centre; files grow with their code links;
 * symbols orbit their file; every folder gets a convex hull.
 */
export function layoutGraph(graph: ProjectGraph): Layout {
  const children = new Map<string, GraphNode[]>();
  for (const n of graph.nodes) {
    if (!n.parent) continue;
    const list = children.get(n.parent) ?? [];
    list.push(n);
    children.set(n.parent, list);
  }
  const degree = new Map<string, number>();
  for (const l of graph.links) {
    degree.set(l.source, (degree.get(l.source) ?? 0) + l.weight);
    degree.set(l.target, (degree.get(l.target) ?? 0) + l.weight);
  }
  const fileRadius = (n: GraphNode) => {
    const symbols = (children.get(n.id) ?? []).length;
    return Math.min(33, 6.5 + 1.75 * Math.sqrt((degree.get(n.id) ?? 0) + symbols));
  };
  const orbit = (n: GraphNode) => ((children.get(n.id) ?? []).length ? 9 : 0);

  // Bottom-up: pack each folder's contents into local coordinates.
  const pack = (folder: GraphNode): Item => {
    const items: Item[] = [];
    for (const child of children.get(folder.id) ?? []) {
      if (child.kind === "folder") items.push(pack(child));
      else if (child.kind === "file")
        items.push({ id: child.id, r: fileRadius(child) + orbit(child), x: 0, y: 0 });
      else if (child.kind === "note") items.push({ id: child.id, r: 7, x: 0, y: 0 });
    }
    items.sort((a, b) => b.r - a.r);
    placeItems(items);
    // Centre the cluster on its bounding box, so its enclosing circle stays tight.
    if (items.length > 1) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const it of items) {
        x0 = Math.min(x0, it.x - it.r);
        y0 = Math.min(y0, it.y - it.r);
        x1 = Math.max(x1, it.x + it.r);
        y1 = Math.max(y1, it.y + it.r);
      }
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      for (const it of items) {
        it.x -= cx;
        it.y -= cy;
      }
    }
    let r = 12;
    for (const it of items) r = Math.max(r, Math.hypot(it.x, it.y) + it.r);
    return { id: folder.id, r: r + 6, x: 0, y: 0, children: items };
  };
  const rootNode = graph.nodes.find((n) => n.kind === "folder" && !n.parent);
  const placed = new Map<string, Placed>();
  const hulls: Hull[] = [];
  if (!rootNode) return { placed, hulls, bounds: { minX: -1, minY: -1, maxX: 1, maxY: 1 } };
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const root = pack(rootNode);

  // Top-down: absolute positions, colour groups, hull points.
  const leafPoints = new Map<string, [number, number][]>();
  const place = (
    item: Item,
    ox: number,
    oy: number,
    group: number,
    depth: number,
  ): [number, number][] => {
    const node = byId.get(item.id);
    const x = ox + item.x;
    const y = oy + item.y;
    if (!node) return [];
    if (!item.children) {
      const r = node.kind === "file" ? fileRadius(node) : 6;
      placed.set(node.id, {
        id: node.id,
        node,
        x,
        y,
        r,
        group,
        depth,
        degree: degree.get(node.id) ?? 0,
      });
      const symbols = node.kind === "file" ? (children.get(node.id) ?? []) : [];
      symbols.forEach((s, i) => {
        const a = (i / symbols.length) * Math.PI * 2 + hash(node.id);
        const orbitR = r + 5 + (i % 3) * 3;
        placed.set(s.id, {
          id: s.id,
          node: s,
          x: x + Math.cos(a) * orbitR,
          y: y + Math.sin(a) * orbitR,
          r: 1.6,
          group,
          depth: depth + 1,
          degree: 0,
        });
      });
      return ring(x, y, item.r + 3);
    }
    placed.set(node.id, { id: node.id, node, x, y, r: item.r, group, depth, degree: 0 });
    const points: [number, number][] = [];
    item.children.forEach((child, i) => {
      const g = depth === 0 ? i : group;
      points.push(...place(child, x, y, g, depth + 1));
    });
    if (points.length === 0) points.push(...ring(x, y, 16));
    const hull = convexHull(points);
    leafPoints.set(node.id, hull);
    if (depth > 0) {
      hulls.push({
        id: node.id,
        label: node.path,
        path: node.path,
        group,
        depth,
        points: hull,
        cx: x,
        cy: y,
      });
    }
    // Pad the hull a little for the parent, so nested hulls never touch.
    return hull.map(([px, py]) => {
      const dx = px - x;
      const dy = py - y;
      const d = Math.hypot(dx, dy) || 1;
      return [px + (dx / d) * 8, py + (dy / d) * 8] as [number, number];
    });
  };
  place(root, 0, 0, 0, 0);
  hulls.sort((a, b) => a.depth - b.depth);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of placed.values()) {
    if (p.node.kind === "folder") continue;
    minX = Math.min(minX, p.x - p.r);
    minY = Math.min(minY, p.y - p.r);
    maxX = Math.max(maxX, p.x + p.r);
    maxY = Math.max(maxY, p.y + p.r);
  }
  if (!Number.isFinite(minX))
    return { placed, hulls, bounds: { minX: -50, minY: -50, maxX: 50, maxY: 50 } };
  return { placed, hulls, bounds: { minX, minY, maxX, maxY } };
}

/** Packs circles (largest first) as close to the origin as they fit without overlapping. */
function placeItems(items: Item[]) {
  if (items.length > 70) {
    // Big folders: a sunflower spiral is near enough and stays linear.
    const avg = items.reduce((s, it) => s + it.r, 0) / items.length;
    const step = avg * 2 + GAP;
    let k = 0;
    for (const it of items) {
      const d = step * 0.62 * Math.sqrt(k + (it.r > avg * 2 ? 0 : 0.5));
      const a = k * 2.39996;
      it.x = Math.cos(a) * d * 1.15;
      it.y = Math.sin(a) * d * 1.15;
      k += Math.max(1, (it.r / avg) ** 2);
    }
    return;
  }
  const done: Item[] = [];
  for (const it of items) {
    if (done.length === 0) {
      it.x = 0;
      it.y = 0;
      done.push(it);
      continue;
    }
    let best: [number, number] | undefined;
    let bestD = Infinity;
    for (const p of done) {
      for (let s = 0; s < 28; s++) {
        const a = (s / 28) * Math.PI * 2 + p.r;
        const d = p.r + it.r + GAP;
        const x = p.x + Math.cos(a) * d;
        const y = p.y + Math.sin(a) * d;
        const dist = Math.hypot(x, y);
        if (dist >= bestD) continue;
        if (done.some((q) => Math.hypot(q.x - x, q.y - y) < q.r + it.r + GAP - 0.5)) continue;
        best = [x, y];
        bestD = dist;
      }
    }
    [it.x, it.y] = best ?? [0, (done.at(-1)?.y ?? 0) + 200];
    done.push(it);
  }
}

function ring(x: number, y: number, r: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    out.push([x + Math.cos(a) * r, y + Math.sin(a) * r]);
  }
  return out;
}

/** Monotone-chain convex hull. */
export function convexHull(points: [number, number][]): [number, number][] {
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length <= 2) return pts;
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of pts) {
    while (
      lower.length >= 2 &&
      cross(
        lower[lower.length - 2] as [number, number],
        lower[lower.length - 1] as [number, number],
        p,
      ) <= 0
    )
      lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i] as [number, number];
    while (
      upper.length >= 2 &&
      cross(
        upper[upper.length - 2] as [number, number],
        upper[upper.length - 1] as [number, number],
        p,
      ) <= 0
    )
      upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

export function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return ((h >>> 0) % 1000) / 159;
}
