export type PointerPoint = { x: number; y: number };
export type PointerRect = { left: number; top: number; right: number; bottom: number };

/**
 * Safe polygon for a hover submenu: the pointer's exit point plus the panel's
 * four corners. This is also known as menu aim / a pointer grace area.
 */
export function insideSubmenuSafePolygon(
  point: PointerPoint,
  origin: PointerPoint,
  panel: PointerRect,
): boolean {
  const corners = [
    { x: panel.left, y: panel.top },
    { x: panel.right, y: panel.top },
    { x: panel.right, y: panel.bottom },
    { x: panel.left, y: panel.bottom },
  ];
  const polygon = [origin, ...corners];
  let inside = false;

  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const a = polygon[previous];
    const b = polygon[index];
    if (!a || !b) continue;
    if (onSegment(point, a, b)) return true;
    if (a.y > point.y !== b.y > point.y) {
      const crossingX = ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
      if (point.x < crossingX) inside = !inside;
    }
  }
  return inside;
}

function onSegment(point: PointerPoint, a: PointerPoint, b: PointerPoint): boolean {
  const cross = (point.y - a.y) * (b.x - a.x) - (point.x - a.x) * (b.y - a.y);
  if (Math.abs(cross) > 1e-6) return false;
  return (
    point.x >= Math.min(a.x, b.x) - 1e-6 &&
    point.x <= Math.max(a.x, b.x) + 1e-6 &&
    point.y >= Math.min(a.y, b.y) - 1e-6 &&
    point.y <= Math.max(a.y, b.y) + 1e-6
  );
}
