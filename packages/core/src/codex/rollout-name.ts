export type RolloutName = {
  time: string;
  threadId: string;
  segmentId?: string;
  compressed: boolean;
};

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ROLLOUT_NAME_RE = new RegExp(
  String.raw`^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-(${UUID})(?:_(${UUID}))?\.jsonl(\.zst)?$`,
  "i",
);

export function parseRolloutName(path: string): RolloutName | undefined {
  const name = path.split(/[\\/]/).pop() ?? path;
  const m = ROLLOUT_NAME_RE.exec(name);
  const [, time, threadId, segmentId, zst] = m ?? [];
  if (time === undefined || threadId === undefined) return undefined;
  return {
    time,
    threadId: threadId.toLowerCase(),
    ...(segmentId === undefined ? {} : { segmentId: segmentId.toLowerCase() }),
    compressed: zst !== undefined,
  };
}
