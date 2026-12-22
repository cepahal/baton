import { type Edge, EdgeLabelRenderer, type EdgeProps } from "@xyflow/react";
import { cablePath, type Point, type Route } from "../../lib/cable-routing.js";
import type { LinkLevel } from "../../lib/canvas-model.js";
import { HIGHLIGHT_COLORS, type Highlight } from "../../lib/link-highlight.js";

export type LinkEdgeData = {
  label: string;
  level: LinkLevel;
  directed: boolean;
  shared: string[];
  color: string;
  santaro?: true;
  route?: Route;
  highlight?: Highlight;
};

export type LinkEdgeType = Edge<LinkEdgeData, "link">;

const LIGHT: Record<LinkLevel, string> = { none: "#ffc27a", file: "#ff9aa6", lines: "#ffd1d7" };

export function LinkEdge({ id, data, style }: EdgeProps<LinkEdgeType>) {
  const route = data?.route;
  const start = route?.points[0];
  const end = route?.points.at(-1);
  if (!data || !route || !start || !end) return null;
  const conflict = data.level !== "none";
  const width = Number(style?.strokeWidth ?? 2);
  const before = route.points.at(-2) ?? start;
  const angle = (Math.atan2(end.y - before.y, end.x - before.x) * 180) / Math.PI;
  const d = cablePath(route.points);
  const lit = data.highlight ? HIGHLIGHT_COLORS[data.highlight] : undefined;
  const color = lit ?? data.color;
  const tip = lit ?? LIGHT[data.level];
  const title =
    data.shared.length > 0
      ? data.santaro
        ? data.shared.join(", ")
        : `Possible merge conflict${data.level === "lines" ? " (same lines)" : ""}: ${data.shared.join(", ")}`
      : data.label || undefined;
  const ports = (
    <>
      <circle className="link-port is-source" cx={start.x} cy={start.y} r={3.5} stroke={color} />
      <circle className="link-port is-target" cx={end.x} cy={end.y} r={4} fill={tip} />
    </>
  );
  const arrow = data.directed && (
    <path
      className="link-arrow"
      d="M 0 0 L -9 -5 L -9 5 Z"
      transform={`translate(${end.x} ${end.y}) rotate(${angle})`}
      fill={tip}
    />
  );
  const label = labelPoint(route.points);
  return (
    <>
      <path
        className={`link-halo is-${data.level}`}
        d={d}
        stroke={color}
        strokeWidth={width * (conflict ? 6 : 3)}
        fill="none"
      />
      <path
        id={id}
        className="react-flow__edge-path link-core"
        d={d}
        style={{ ...style, strokeWidth: lit ? width + 1 : width, ...(lit ? { stroke: lit } : {}) }}
        fill="none"
        {...(conflict ? { pathLength: 100, strokeDasharray: "46 8 46" } : {})}
      />
      <path
        className="react-flow__edge-interaction"
        d={d}
        fill="none"
        stroke="transparent"
        strokeWidth={22}
      />
      <path className="link-sheen" d={d} fill="none" strokeWidth={Math.max(0.6, width / 3)} />
      {ports}
      {arrow}
      {data.label && (
        <EdgeLabelRenderer>
          <div
            className={`link-label is-${data.level}${data.santaro ? " is-santaro" : ""} nodrag nopan`}
            style={{
              transform: `translate(-50%, -50%) translate(${label.x}px, ${label.y}px)`,
              color: data.level === "none" ? undefined : data.color,
            }}
            title={title}
          >
            {data.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export function labelPoint(points: readonly Point[]): Point {
  let best = { x: points[0]?.x ?? 0, y: points[0]?.y ?? 0 };
  let longest = -1;
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1] as Point;
    const b = points[index] as Point;
    const span = Math.abs(b.x - a.x) * 2 + Math.abs(b.y - a.y);
    if (span > longest) {
      longest = span;
      best = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
  }
  return best;
}
