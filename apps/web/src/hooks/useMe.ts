import type { MeResponse } from "@baton/core";
import { useCallback, useEffect, useState } from "react";
import { fetchMe } from "../lib/handoff-api.js";

export function useMe(): { me: MeResponse | undefined; refresh(): void } {
  const [me, setMe] = useState<MeResponse | undefined>(undefined);
  const refresh = useCallback(() => {
    fetchMe().then(setMe, () => undefined);
  }, []);
  useEffect(refresh, [refresh]);
  return { me, refresh };
}
