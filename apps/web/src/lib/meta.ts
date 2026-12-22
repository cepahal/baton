import type { BatonEvent } from "@baton/core";

export function metaString(event: BatonEvent, key: string): string | undefined {
  const v = event.meta?.[key];
  return typeof v === "string" ? v : undefined;
}

export function metaNumber(event: BatonEvent, key: string): number | undefined {
  const v = event.meta?.[key];
  return typeof v === "number" ? v : undefined;
}

export function metaBool(event: BatonEvent, key: string): boolean {
  return event.meta?.[key] === true;
}
