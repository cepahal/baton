import type { CanvasPoint } from "@baton/core";
import { alongOf, DEFAULT_FLOW, type FlowDirection, flowPoint } from "./flow.js";

const MIN_HANDLE = 48;
const MAX_LOOP_HANDLE = 160;

export function noodlePath(
  from: CanvasPoint,
  to: CanvasPoint,
  flow: FlowDirection = DEFAULT_FLOW,
): string {
  const run = alongOf(flow, to) - alongOf(flow, from);
  const half = Math.max(MIN_HANDLE, Math.abs(run) / 2);
  const reach = run < 0 ? Math.min(MAX_LOOP_HANDLE, half) : half;
  const handle = flowPoint(flow, reach, 0);
  const at = (x: number, y: number) => `${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`;
  return `M ${at(from.x, from.y)} C ${at(from.x + handle.x, from.y + handle.y)} ${at(to.x - handle.x, to.y - handle.y)} ${at(to.x, to.y)}`;
}

export const noodleMiddle = (from: CanvasPoint, to: CanvasPoint): CanvasPoint => ({
  x: (from.x + to.x) / 2,
  y: (from.y + to.y) / 2,
});
