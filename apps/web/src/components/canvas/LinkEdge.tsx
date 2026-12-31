import { type Edge, EdgeLabelRenderer, type EdgeProps, Position } from "@xyflow/react";
import type { LinkLevel } from "../../lib/canvas-model.js";
import { HIGHLIGHT_COLORS, type Highlight } from "../../lib/link-highlight.js";
import { noodleMiddle, noodlePath } from "../../lib/noodle.js";

export type LinkEdgeData = {
  label: string;
  level: LinkLevel;
  directed: boolean;
  shared: string[];
  color: string;
  santaro?: true;
  highlight?: Highlight;
};

export type LinkEdgeType = Edge<LinkEdgeData, "link">;

const OUTLINE = 3;

export function LinkEdge(props: EdgeProps<LinkEdgeType>) {
  const { id, data, style } = props;
  if (!data) return null;
  const from = { x: props.sourceX, y: props.sourceY };
  const to = { x: props.targetX, y: props.targetY };
  const width = Number(style?.strokeWidth ?? 3);
  const d = noodlePath(
    from,
    to,
    props.sourcePosition === Position.Right ? "left-to-right" : "top-to-bottom",
  );
  const lit = data.highlight ? HIGHLIGHT_COLORS[data.highlight] : undefined;
  const drawn = lit ? width + 1 : width;
  const title =
    data.shared.length > 0
      ? data.santaro
        ? data.shared.join(", ")
        : `Possible merge conflict${data.level === "lines" ? " (same lines)" : ""}: ${data.shared.join(", ")}`
      : data.label || undefined;
  const label = noodleMiddle(from, to);
  return (
    <>
      <path className="link-outline" d={d} strokeWidth={drawn + OUTLINE} fill="none" />
      <path
        id={id}
        className="react-flow__edge-path link-core"
        d={d}
        style={{ ...style, strokeWidth: drawn, ...(lit ? { stroke: lit } : {}) }}
        fill="none"
      />
      <path
        className="react-flow__edge-interaction"
        d={d}
        fill="none"
        stroke="transparent"
        strokeWidth={22}
      />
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
