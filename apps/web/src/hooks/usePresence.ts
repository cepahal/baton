import { useEffect, useState } from "react";

/**
 * Keeps the last defined `value` around for `ms` after it becomes undefined,
 * so a panel can play its closing animation before it unmounts.
 */
export function usePresence<T>(value: T | undefined, ms: number) {
  const [last, setLast] = useState(value);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    if (value !== undefined) {
      setLast(value);
      setLeaving(false);
      return;
    }
    setLeaving(true);
    const timer = setTimeout(() => {
      setLast(undefined);
      setLeaving(false);
    }, ms);
    return () => clearTimeout(timer);
  }, [value, ms]);

  // The current value wins at once; only a disappearing one lingers.
  return value !== undefined
    ? { value, leaving: false }
    : { value: leaving ? last : undefined, leaving };
}
