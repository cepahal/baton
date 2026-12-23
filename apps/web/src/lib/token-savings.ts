import type { SantaroUsage } from "@baton/core";

const LOCAL_BACKENDS: ReadonlySet<string> = new Set(["local", "ollama", "opencode"]);

export function tokenSavings(history: SantaroUsage["history"]): {
  saved: number;
  delegated: number;
  share: number;
} {
  let saved = 0;
  let delegated = 0;
  for (const bucket of history) {
    delegated += bucket.tokens;
    if (LOCAL_BACKENDS.has(bucket.model)) saved += bucket.tokens;
  }
  return { saved, delegated, share: delegated ? saved / delegated : 0 };
}
