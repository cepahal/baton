import { useEffect, useState } from "react";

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

  return value !== undefined
    ? { value, leaving: false }
    : { value: leaving ? last : undefined, leaving };
}
