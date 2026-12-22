import type { CanvasMessage, CanvasPositions } from "@baton/core";
import { useCallback, useEffect, useState } from "react";
import { fetchCanvas, saveCanvas } from "../lib/canvas-api.js";

export type CanvasPositionsState = {
  positions: CanvasPositions;
  onMessage(message: CanvasMessage): void;
  move(moved: CanvasPositions): void;
  remove(keys: readonly string[]): void;
  error: string | undefined;
};

export function useCanvasPositions(): CanvasPositionsState {
  const [positions, setPositions] = useState<CanvasPositions>({});
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    fetchCanvas(controller.signal).then(
      (loaded) => setPositions((p) => ({ ...loaded, ...p })),
      (err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => controller.abort();
  }, []);

  const onMessage = useCallback((message: CanvasMessage) => {
    setPositions((p) => applyCanvasMessage(p, message));
  }, []);

  const report = useCallback((saving: Promise<void>) => {
    saving.then(
      () => setError(undefined),
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);

  const move = useCallback(
    (moved: CanvasPositions) => {
      setPositions((p) => ({ ...p, ...moved }));
      report(saveCanvas(moved));
    },
    [report],
  );

  const remove = useCallback(
    (keys: readonly string[]) => {
      setPositions((p) =>
        applyCanvasMessage(p, { type: "canvas", positions: {}, removed: [...keys] }),
      );
      report(saveCanvas({}, keys));
    },
    [report],
  );

  return { positions, onMessage, move, remove, error };
}

export function applyCanvasMessage(
  positions: CanvasPositions,
  message: CanvasMessage,
): CanvasPositions {
  if (message.snapshot) return { ...message.positions };
  const next = { ...positions, ...message.positions };
  for (const key of message.removed ?? []) delete next[key];
  return next;
}
