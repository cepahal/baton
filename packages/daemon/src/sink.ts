import type { BatonEvent, RepoInfo } from "@baton/core";

export type PublishOptions = {
  backlog?: boolean;
  source?: string;
  repos?: Record<string, RepoInfo>;
};

export interface EventSink {
  publish(events: readonly BatonEvent[], options?: PublishOptions): void | Promise<void>;
}
