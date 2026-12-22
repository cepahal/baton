export type SpiderSpot = { id: string; x: number; y: number };

export function nextSpider(
  spiders: readonly SpiderSpot[],
  centre: { x: number; y: number },
  current: string | undefined,
  backwards = false,
): SpiderSpot | undefined {
  if (spiders.length === 0) return undefined;
  const ordered = [...spiders].sort((a, b) => a.id.localeCompare(b.id));
  const at = current === undefined ? -1 : ordered.findIndex((s) => s.id === current);
  if (at < 0) {
    let best = ordered[0];
    let bestD = Infinity;
    for (const s of ordered) {
      const d = Math.hypot(s.x - centre.x, s.y - centre.y);
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    return best;
  }
  const step = backwards ? ordered.length - 1 : 1;
  return ordered[(at + step) % ordered.length];
}
