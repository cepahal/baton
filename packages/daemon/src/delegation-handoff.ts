import { randomUUID } from "node:crypto";
import type { AgentChoiceData, BatonEvent, DelegationOrder } from "@baton/core";
import type { Run } from "./conversation-store.js";
import { userWorkers } from "./delegation-flow.js";

const RECENT_MS = 24 * 60 * 60 * 1000;
const FULL_CONTEXT_CHARS = 600_000;
const LOCAL_CONTEXT_CHARS = 40_000;

type Conversation = { run: Run; events: BatonEvent[] };

export function leadOf(run: Run, choices: AgentChoiceData[]): string | undefined {
  return (
    run.handoff ??
    choices.find(
      (choice) => choice.backend === run.agent && (choice.model ?? "default") === run.model,
    )?.id
  );
}

function lastActive({ events }: Conversation): number {
  return Date.parse(events.at(-1)?.ts ?? "") || 0;
}

export function openConversations(
  conversations: Iterable<Conversation>,
  now = Date.now(),
): Conversation[] {
  const all = [...conversations];
  const latest = all.reduce<Conversation | undefined>(
    (best, one) => (best && lastActive(best) >= lastActive(one) ? best : one),
    undefined,
  );
  return all.filter(
    (one) =>
      one.run.state === "running" ||
      one.run.state === "waiting" ||
      (one === latest && now - lastActive(one) < RECENT_MS),
  );
}

export type Affected = { run: Run; lead?: string };

export function affectedBy(
  before: DelegationOrder,
  after: DelegationOrder,
  runs: Run[],
  choices: AgentChoiceData[],
): Affected[] {
  return runs.flatMap((run) => {
    const lead = leadOf(run, choices);
    const nextLead = lead === before[0] ? after[0] : lead;
    if (lead !== undefined && nextLead !== undefined && nextLead !== lead)
      return [{ run, lead: nextLead }];
    if (run.orchestratorOnly) return [];
    const workers = userWorkers(before, lead ?? "").join("\n");
    return workers === userWorkers(after, nextLead ?? "").join("\n") ? [] : [{ run }];
  });
}

export function takeOver(run: Run, choice: AgentChoiceData): Run {
  const { handoff: _done, externalSessionId, ...rest } = run;
  const next = {
    ...rest,
    agent: choice.backend,
    model: choice.model ?? "default",
    effort: choice.efforts.includes(run.effort)
      ? run.effort
      : choice.efforts.includes("medium")
        ? "medium"
        : (choice.efforts[0] ?? "default"),
  };
  const hasSession =
    externalSessionId !== undefined || (run.agent === "claude-code" && run.resumed);
  if (run.agent === choice.backend && hasSession)
    return { ...next, ...(externalSessionId ? { externalSessionId } : {}) };
  return { ...next, resumed: false, cliSession: randomUUID(), reread: true };
}

const SPEAKERS: Partial<Record<BatonEvent["kind"], string>> = {
  prompt: "User",
  reply: "Assistant",
  tool_call: "Tool call",
  tool_result: "Tool result",
};

export function handoffPrompt(run: Run, message: string, events: BatonEvent[]): string {
  const current = events.findLastIndex((event) => event.kind === "prompt");
  const transcript = events
    .slice(0, Math.max(current, 0))
    .flatMap((event) => {
      const speaker = SPEAKERS[event.kind];
      return speaker ? [`${speaker}: ${event.text}`] : [];
    })
    .join("\n\n");
  if (!transcript) return message;
  const limit = run.agent === "ollama" ? LOCAL_CONTEXT_CHARS : FULL_CONTEXT_CHARS;
  const kept =
    transcript.length > limit
      ? `[The oldest part did not fit and was left out.]\n${transcript.slice(-limit)}`
      : transcript;
  return `You are taking over this task from another model. Everything so far:\n${kept}\n\nUser: ${message}`;
}
