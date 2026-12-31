import type { CanvasPoint } from "@baton/core";
import { z } from "zod";

export const FlowDirection = z.enum(["top-to-bottom", "left-to-right"]);
export type FlowDirection = z.infer<typeof FlowDirection>;

export const DEFAULT_FLOW: FlowDirection = "top-to-bottom";

export const alongOf = (flow: FlowDirection, point: CanvasPoint): number =>
  flow === "left-to-right" ? point.x : point.y;

export const flowPoint = (flow: FlowDirection, along: number, across: number): CanvasPoint =>
  flow === "left-to-right" ? { x: along, y: across } : { x: across, y: along };

type Line = { source: string; target: string; directed: boolean };

export function orientLinks<T extends Line>(
  links: readonly T[],
  spots: ReadonlyMap<string, CanvasPoint>,
  flow: FlowDirection,
): T[] {
  return links.map((link) => {
    const from = spots.get(link.source);
    const to = spots.get(link.target);
    if (link.directed || !from || !to || alongOf(flow, from) <= alongOf(flow, to)) return link;
    return { ...link, source: link.target, target: link.source };
  });
}
