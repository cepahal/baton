export type Highlight = "path" | "linked";

export const HIGHLIGHT_COLORS: Record<Highlight, string> = {
  path: "#ffffff",
  linked: "#3ddc84",
};

const HIGHLIGHT_Z: Record<Highlight, number> = { linked: 1000, path: 1001 };

type Line = {
  id: string;
  source: string;
  target: string;
  className?: string | undefined;
  zIndex?: number | undefined;
  data?: { directed?: boolean } | undefined;
};

export function lightUp<T extends Line>(lines: T[], hovered: string | undefined): T[] {
  const over = lines.find((line) => line.id === hovered);
  if (!over) return lines;
  const endpoint = over.data?.directed ? over.target : undefined;
  return lines.map((line) => {
    const onward = line.data?.directed && line.source === endpoint;
    const highlight: Highlight | undefined = line === over ? "path" : onward ? "linked" : undefined;
    if (!highlight) return line;
    return {
      ...line,
      className: `${line.className ?? ""} is-lit`.trim(),
      zIndex: HIGHLIGHT_Z[highlight],
      data: { ...line.data, highlight },
    };
  });
}
