export type Point = { x: number; y: number };
export type Size = { w: number; h: number };

function hits(a: Point, b: Point, size: Size, gap: number): boolean {
  return (
    a.x < b.x + size.w + gap &&
    b.x < a.x + size.w + gap &&
    a.y < b.y + size.h + gap &&
    b.y < a.y + size.h + gap
  );
}

export function resolveOverlap(
  moved: Point,
  others: readonly Point[],
  size: Size,
  gap: number,
): Point {
  const free = (p: Point) => !others.some((o) => hits(p, o, size, gap));
  if (free(moved)) return moved;
  const sx = size.w + gap;
  const sy = size.h + gap;
  for (let ring = 1; ring <= 50; ring++) {
    const cands: Point[] = [];
    for (let i = -ring; i <= ring; i++) {
      cands.push({ x: moved.x + ring * sx, y: moved.y + i * sy });
      cands.push({ x: moved.x + i * sx, y: moved.y + ring * sy });
      cands.push({ x: moved.x - ring * sx, y: moved.y + i * sy });
      cands.push({ x: moved.x + i * sx, y: moved.y - ring * sy });
    }
    const dist = (p: Point) => Math.hypot(p.x - moved.x, p.y - moved.y);
    cands.sort((a, b) => dist(a) - dist(b));
    const hit = cands.find(free);
    if (hit) return hit;
  }
  return moved;
}
