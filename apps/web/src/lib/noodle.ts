import type { CanvasPoint } from "@baton/core";

const MIN_HANDLE = 48;
const MAX_HANDLE = 160;

export function noodlePath(from: CanvasPoint, to: CanvasPoint): string {
  const reach = Math.min(MAX_HANDLE, Math.max(MIN_HANDLE, Math.abs(to.x - from.x) / 2));
  const at = (x: number, y: number) => `${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`;
  return `M ${at(from.x, from.y)} C ${at(from.x + reach, from.y)} ${at(to.x - reach, to.y)} ${at(to.x, to.y)}`;
}

export const noodleMiddle = (from: CanvasPoint, to: CanvasPoint): CanvasPoint => ({
  x: (from.x + to.x) / 2,
  y: (from.y + to.y) / 2,
});
