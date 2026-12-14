import {
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  type InternalNode,
  useInternalNode,
} from "@xyflow/react";
import type { LinkLevel } from "../../lib/canvas-model.js";

export type LinkEdgeData = {
  label: string;
  level: LinkLevel;
  /** Draw an arrow mid-line pointing from source to target. */
  directed: boolean;
  shared: string[];
  color: string;
  santaro?: true;
};

export type LinkEdgeType = Edge<LinkEdgeData, "link">;

type Point = { x: number; y: number };
type Rect = Point & { width: number; height: number };

/**
 * A curved route between two cards' edges: a soft halo under a crisp core
 * whose gradient runs from source to target, with ports at both ends and, for
 * a flow, an arrow riding the middle of the curve. Static, no animation.
 */
export function LinkEdge({ id, source, target, data, style }: EdgeProps<LinkEdgeType>) {
  const from = rectOf(useInternalNode(source));
  const to = rectOf(useInternalNode(target));
  if (!from || !to || !data) return null;
  const { start, end } = floatingLine(from, to);
  const curve = bezier(start, end);
  const { mid, angle } = curveMiddle(curve);
  const conflict = data.level !== "none";
  const d = `M ${r(start.x)} ${r(start.y)} C ${r(curve.c1.x)} ${r(curve.c1.y)} ${r(curve.c2.x)} ${r(curve.c2.y)} ${r(end.x)} ${r(end.y)}`;
  const gradient = `link-grad-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const width = Number(style?.strokeWidth ?? 2);
  return (
    <>
      <defs>
        <linearGradient
          id={gradient}
          gradientUnits="userSpaceOnUse"
          x1={start.x}
          y1={start.y}
          x2={end.x}
          y2={end.y}
        >
          <stop offset="0%" stopColor={data.color} stopOpacity={0.25} />
          <stop offset="55%" stopColor={data.color} stopOpacity={0.85} />
          <stop offset="100%" stopColor={LIGHT[data.level]} stopOpacity={1} />
        </linearGradient>
      </defs>
      <path
        className={`link-halo is-${data.level}`}
        d={d}
        stroke={data.color}
        strokeWidth={width * (conflict ? 6 : 4)}
        fill="none"
      />
      <path
        id={id}
        className="react-flow__edge-path link-core"
        d={d}
        style={{ ...style, stroke: `url(#${gradient})`, strokeWidth: width }}
        fill="none"
        {...(conflict ? { pathLength: 100, strokeDasharray: "46 8 46" } : {})}
      />
      <path className="link-sheen" d={d} fill="none" strokeWidth={Math.max(0.6, width / 3)} />
      <circle
        className="link-port is-source"
        cx={start.x}
        cy={start.y}
        r={3.5}
        stroke={data.color}
      />
      <circle
        className="link-port is-target"
        cx={end.x}
        cy={end.y}
        r={4}
        fill={LIGHT[data.level]}
      />
      {data.directed && (
        <path
          className="link-arrow"
          d="M 9 0 L -7 -7 L -3 0 L -7 7 Z"
          transform={`translate(${mid.x} ${mid.y}) rotate(${angle})`}
          fill={LIGHT[data.level]}
        />
      )}
      {data.label && (
        <EdgeLabelRenderer>
          <div
            className={`link-label is-${data.level}${data.santaro ? " is-santaro" : ""} nodrag nopan`}
            style={{
              transform: `translate(-50%, ${data.directed || conflict ? "12px" : "-50%"}) translate(${mid.x}px, ${mid.y}px)`,
              color: data.level === "none" ? undefined : data.color,
            }}
            title={
              data.shared.length > 0
                ? data.santaro
                  ? data.shared.join(", ")
                  : `Possible merge conflict${data.level === "lines" ? " (same lines)" : ""}: ${data.shared.join(", ")}`
                : undefined
            }
          >
            {data.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

/** The bright end of each link's gradient. */
const LIGHT: Record<LinkLevel, string> = { none: "#ffc27a", file: "#ff9aa6", lines: "#ffd1d7" };

type Curve = { start: Point; c1: Point; c2: Point; end: Point };

/** Control points pulled along the dominant axis, so routes leave cards squarely. */
export function bezier(start: Point, end: Point): Curve {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const k = 0.45;
  return Math.abs(dx) >= Math.abs(dy)
    ? { start, c1: { x: start.x + dx * k, y: start.y }, c2: { x: end.x - dx * k, y: end.y }, end }
    : { start, c1: { x: start.x, y: start.y + dy * k }, c2: { x: end.x, y: end.y - dy * k }, end };
}

/** The curve's midpoint and its direction there, in degrees. */
export function curveMiddle({ start, c1, c2, end }: Curve): { mid: Point; angle: number } {
  const mid = {
    x: (start.x + 3 * c1.x + 3 * c2.x + end.x) / 8,
    y: (start.y + 3 * c1.y + 3 * c2.y + end.y) / 8,
  };
  const tx = end.x + c2.x - c1.x - start.x;
  const ty = end.y + c2.y - c1.y - start.y;
  return { mid, angle: (Math.atan2(ty, tx) * 180) / Math.PI };
}

/** Pixels left open in the middle of a conflict line (the "split"). */
export const SPLIT_GAP = 28;

/**
 * A straight line from `a` to `b` broken in the middle: two segments with a
 * `gap` between them, each ending in a short tick across the line. A line
 * shorter than the gap plus ticks is drawn whole.
 */
export function splitPath(a: Point, b: Point, gap: number): string {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len <= gap + 8) return `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
  const ux = dx / len;
  const uy = dy / len;
  const half = (len - gap) / 2;
  const p1 = { x: a.x + ux * half, y: a.y + uy * half };
  const p2 = { x: b.x - ux * half, y: b.y - uy * half };
  // Ticks perpendicular to the line, slanted like a break mark.
  const t = 7;
  const tick = (p: Point) =>
    `M ${r(p.x - uy * t - ux * 3)} ${r(p.y + ux * t - uy * 3)} L ${r(p.x + uy * t + ux * 3)} ${r(p.y - ux * t + uy * 3)}`;
  return [
    `M ${r(a.x)} ${r(a.y)} L ${r(p1.x)} ${r(p1.y)}`,
    tick(p1),
    `M ${r(p2.x)} ${r(p2.y)} L ${r(b.x)} ${r(b.y)}`,
    tick(p2),
  ].join(" ");
}

const r = (n: number) => Math.round(n * 10) / 10;

function rectOf(node: InternalNode | undefined): Rect | undefined {
  if (!node) return undefined;
  const width = node.measured.width ?? 0;
  const height = node.measured.height ?? 0;
  if (width === 0 || height === 0) return undefined;
  return { ...node.internals.positionAbsolute, width, height };
}

/**
 * The segment joining two rectangles' centres, cut where it leaves each one,
 * with its midpoint and direction in degrees.
 */
export function floatingLine(
  a: Rect,
  b: Rect,
): { start: Point; end: Point; mid: Point; angle: number } {
  const ca = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
  const cb = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  const dx = cb.x - ca.x;
  const dy = cb.y - ca.y;
  const exit = (r: Rect, c: Point, sx: number, sy: number): Point => {
    const t = Math.min(
      dx === 0 ? Number.POSITIVE_INFINITY : r.width / 2 / Math.abs(dx),
      dy === 0 ? Number.POSITIVE_INFINITY : r.height / 2 / Math.abs(dy),
    );
    const k = Number.isFinite(t) ? t : 0;
    return { x: c.x + sx * dx * k, y: c.y + sy * dy * k };
  };
  const start = exit(a, ca, 1, 1);
  const end = exit(b, cb, -1, -1);
  return {
    start,
    end,
    mid: { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 },
    angle: (Math.atan2(dy, dx) * 180) / Math.PI,
  };
}
