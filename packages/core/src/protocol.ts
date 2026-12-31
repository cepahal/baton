import { z } from "zod";
import { ContractIssue } from "./contracts/schema.js";
import { DomainClassification, DomainLabel } from "./domain/schema.js";
import { AgentId, BatonEvent } from "./event.js";
import { TouchedFile } from "./files/schema.js";
import {
  HANDOFF_PATCH_MAX,
  Handoff,
  HandoffCode,
  HandoffDelivery,
  HandoffId,
} from "./handoff/schema.js";
import { Note, NoteId } from "./notes/schema.js";
import { SantaroModel } from "./santaro/stream.js";

export const PROTOCOL_VERSION = 2;

const DelegationAgentId = z.string().min(1).max(256);
export const DelegationOrder = z
  .array(DelegationAgentId)
  .min(1)
  .max(64)
  .refine((ids) => new Set(ids).size === ids.length, "Choose distinct agent models.");
export type DelegationOrder = z.infer<typeof DelegationOrder>;

export const DelegationPicks = z.object({
  task: z.string(),
  reason: z.string(),
  agents: z.array(z.object({ id: DelegationAgentId, label: z.string(), local: z.boolean() })),
});
export type DelegationPicks = z.infer<typeof DelegationPicks>;

export const DelegationOrderResponse = z.object({
  version: z.literal(1),
  order: DelegationOrder,
  picks: DelegationPicks.optional(),
});

export const DelegationHandoffRequest = z.object({
  order: DelegationOrder,
  confirmed: z.boolean().default(false),
});

export const DelegationHandoffResponse = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("confirm"),
    delegations: z.array(z.object({ id: z.string(), title: z.string() })),
  }),
  z.object({ status: z.literal("saved"), order: DelegationOrder }),
]);
export type DelegationHandoffResponse = z.infer<typeof DelegationHandoffResponse>;

const HubSeq = z.number().int().nonnegative();

export const Subscription = z.string().min(1);
export type Subscription = z.infer<typeof Subscription>;

export const SubscribeMessage = z.object({
  type: z.literal("subscribe"),
  session: Subscription,
  lastSeq: HubSeq.optional(),
  epoch: z.string().optional(),
});
export type SubscribeMessage = z.infer<typeof SubscribeMessage>;

export const ClientMessage = z.discriminatedUnion("type", [SubscribeMessage]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const SubscribeQuery = z.object({
  session: Subscription.default("all"),
  lastSeq: z.coerce.number().pipe(HubSeq).optional(),
  epoch: z.string().optional(),
});
export type SubscribeQuery = z.infer<typeof SubscribeQuery>;

export const HelloMessage = z.object({
  type: z.literal("hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  epoch: z.string(),
  seq: HubSeq,
  session: Subscription,
});
export type HelloMessage = z.infer<typeof HelloMessage>;

export const EventMessage = z.object({
  type: z.literal("event"),
  seq: HubSeq,
  backlog: z.boolean().optional(),
  event: BatonEvent,
});
export type EventMessage = z.infer<typeof EventMessage>;

export const GapMessage = z.object({
  type: z.literal("gap"),
  fromSeq: HubSeq,
  toSeq: HubSeq,
});
export type GapMessage = z.infer<typeof GapMessage>;

export const ErrorMessage = z.object({
  type: z.literal("error"),
  message: z.string(),
  code: z.enum(["version", "name_taken"]).optional(),
});
export type ErrorMessage = z.infer<typeof ErrorMessage>;

export const CanvasPoint = z.object({ x: z.number().finite(), y: z.number().finite() });
export type CanvasPoint = z.infer<typeof CanvasPoint>;

export const CanvasKey = z
  .string()
  .regex(/^(repo|session):.+/)
  .max(512);
export type CanvasKey = z.infer<typeof CanvasKey>;

export const CanvasPositions = z.record(CanvasKey, CanvasPoint);
export type CanvasPositions = z.infer<typeof CanvasPositions>;

export const CanvasResponse = z.object({ positions: CanvasPositions });
export type CanvasResponse = z.infer<typeof CanvasResponse>;

export const CanvasMoveBody = z.object({
  positions: CanvasPositions,
  removed: z.array(CanvasKey).max(5000).optional(),
});
export type CanvasMoveBody = z.infer<typeof CanvasMoveBody>;

export const CanvasMessage = z.object({
  type: z.literal("canvas"),
  positions: CanvasPositions,
  removed: z.array(CanvasKey).optional(),
  snapshot: z.boolean().optional(),
});
export type CanvasMessage = z.infer<typeof CanvasMessage>;

export const HandoffMessage = z.object({ type: z.literal("handoff"), handoff: Handoff });
export type HandoffMessage = z.infer<typeof HandoffMessage>;

export const NotesMessage = z.object({
  type: z.literal("notes"),
  notes: z.array(Note),
  removed: z.array(NoteId).optional(),
  snapshot: z.boolean().optional(),
});
export type NotesMessage = z.infer<typeof NotesMessage>;

export const SessionRemovedMessage = z.object({
  type: z.literal("session_removed"),
  sessionId: z.string().min(1),
});
export type SessionRemovedMessage = z.infer<typeof SessionRemovedMessage>;

export const WhoamiResponse = z.object({
  ok: z.literal(true),
  app: z.string(),
  protocol: z.number().int().positive(),
  now: z.iso.datetime({ offset: true }),
});
export type WhoamiResponse = z.infer<typeof WhoamiResponse>;

export const ServerMessage = z.discriminatedUnion("type", [
  HelloMessage,
  EventMessage,
  GapMessage,
  ErrorMessage,
  CanvasMessage,
  HandoffMessage,
  NotesMessage,
  SessionRemovedMessage,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

export const RepoInfo = z.object({
  repoId: z.string().min(1).nullable(),
  branch: z.string().min(1).nullable(),
  relativeCwd: z.string().nullable(),
});
export type RepoInfo = z.infer<typeof RepoInfo>;

export const SessionDomain = DomainClassification.extend({
  source: z.enum(["rules", "llm", "override"]),
});
export type SessionDomain = z.infer<typeof SessionDomain>;

export const DomainOverrideBody = z.object({ label: DomainLabel.nullable() });
export type DomainOverrideBody = z.infer<typeof DomainOverrideBody>;

export { TouchedFile };

export const SantaroSession = z.object({
  role: z.enum(["prompt", "orchestrator", "subagent"]),
  parentSessionId: z.string().optional(),
  dependencies: z.array(z.string()).max(32).optional(),
  title: z.string().min(1).max(120).optional(),
  domain: DomainLabel.optional(),
  category: z.string().optional(),
  depth: z.number().int().min(1).max(8).optional(),
  failed: z.boolean().optional(),
});
export type SantaroSession = z.infer<typeof SantaroSession>;

const Source = z.enum(["observed", "estimated"]).catch("estimated");

export const SantaroUsage = z.object({
  enabled: z.boolean(),
  threshold_pct: z.number().optional(),
  models: z.array(
    z.object({
      model: SantaroModel,
      five_hour_pct: z.number(),
      weekly_pct: z.number(),
      five_hour_source: Source.default("estimated"),
      weekly_source: Source.default("estimated"),
      five_hour_reset_at_unix: z.number().int().nullish(),
      weekly_reset_at_unix: z.number().int().nullish(),
      cooldown_until_unix: z.number().int().nullish(),
      observed_at_unix: z.number().int().nullish(),
      attempts: z.number().int().nonnegative().optional(),
      completed: z.number().int().nonnegative().optional(),
    }),
  ),
  history: z
    .array(
      z.object({
        model: SantaroModel,
        at: z.number().int(),
        tokens: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  sessions: z
    .array(
      z.object({
        task_id: z.string(),
        model: SantaroModel,
        tokens: z.number().int().nonnegative(),
        at: z.number().int(),
        category: z.string(),
        status: z.string(),
        title: z.string().nullish(),
      }),
    )
    .default([]),
});
export type SantaroUsage = z.infer<typeof SantaroUsage>;

export const SantaroClaims = z.object({
  now: z.number().int(),
  claims: z
    .array(
      z.object({
        task_id: z.string(),
        path: z.string(),
        mode: z.enum(["write", "read", "intent"]),
        isolated: z.boolean(),
        granted: z.number().int(),
        expires: z.number().int(),
      }),
    )
    .max(5000),
  events: z
    .array(
      z.object({
        id: z.number().int(),
        at: z.number().int(),
        task_id: z.string(),
        event: z.string().max(64),
        paths: z.array(z.string()).max(1000),
        detail: z.string().nullable(),
      }),
    )
    .max(500),
});
export type SantaroClaims = z.infer<typeof SantaroClaims>;

export const GraphProjects = z.object({
  projects: z
    .array(z.object({ name: z.string().min(1), root: z.string().min(1), keegan: z.boolean() }))
    .max(500),
});
export type GraphProjects = z.infer<typeof GraphProjects>;

export const ProjectGraph = z.object({
  name: z.string(),
  root: z.string(),
  keegan: z.object({ graph: z.boolean(), notes: z.boolean() }),
  truncated: z.boolean(),
  nodes: z
    .array(
      z.object({
        id: z.string().min(1),
        kind: z.enum(["folder", "file", "symbol", "note"]),
        label: z.string(),
        parent: z.string().optional(),
        path: z.string(),
      }),
    )
    .max(20000),
  links: z
    .array(
      z.object({
        source: z.string(),
        target: z.string(),
        kind: z.enum(["imports", "calls", "references"]),
        weight: z.number().int().positive(),
      }),
    )
    .max(40000),
});
export type ProjectGraph = z.infer<typeof ProjectGraph>;

export const GraphAgents = z.object({
  agents: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        agent: z.string(),
        source: z.enum(["santaro", "session"]),
        visits: z.array(z.string()).max(200),
        intends: z.array(z.string()).max(500),
        isolated: z.boolean(),
      }),
    )
    .max(100),
});
export type GraphAgents = z.infer<typeof GraphAgents>;

export const SessionInfo = z.object({
  santaro: SantaroSession.optional(),
  sessionId: z.string().min(1),
  agent: AgentId.default("claude-code"),
  projectPath: z.string(),
  projectName: z.string(),
  lastActivity: z.iso.datetime({ offset: true }),
  events: z.number().int().nonnegative(),
  source: z.string().optional(),
  repo: RepoInfo.optional(),
  domain: SessionDomain.optional(),
  user: z.string().optional(),
  files: z.array(TouchedFile).optional(),
  contractIssues: z.array(ContractIssue).optional(),
});
export type SessionInfo = z.infer<typeof SessionInfo>;

export const SessionsResponse = z.object({ sessions: z.array(SessionInfo) });
export type SessionsResponse = z.infer<typeof SessionsResponse>;

export const EventsQuery = z.object({
  after: z.coerce.number().pipe(HubSeq).default(0),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});
export type EventsQuery = z.infer<typeof EventsQuery>;

export const EventsResponse = z.object({
  epoch: z.string(),
  firstSeq: HubSeq,
  lastSeq: HubSeq,
  events: z.array(EventMessage),
});
export type EventsResponse = z.infer<typeof EventsResponse>;

export const DaemonName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N} ._@-]+$/u, "use letters, digits, spaces and . _ @ -");
export type DaemonName = z.infer<typeof DaemonName>;

export const IngestQuery = z.object({
  name: DaemonName,
  protocol: z.coerce.number().int().positive().optional(),
  app: z.string().max(64).optional(),
  machine: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
});
export type IngestQuery = z.infer<typeof IngestQuery>;

export const PublishMessage = z.object({
  type: z.literal("publish"),
  batch: z.number().int().nonnegative(),
  backlog: z.boolean().optional(),
  events: z.array(BatonEvent).min(1),
  repos: z.record(z.string(), RepoInfo).optional(),
});
export type PublishMessage = z.infer<typeof PublishMessage>;

export const RequestId = z.string().regex(/^[0-9a-z]{1,32}$/);

export const HandoffWriteResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), delivery: HandoffDelivery }),
  z.object({
    ok: z.literal(false),
    error: z.string().max(1000),
    needFolder: z.boolean().optional(),
  }),
]);
export type HandoffWriteResult = z.infer<typeof HandoffWriteResult>;

export const HandoffWrittenMessage = z.object({
  type: z.literal("handoff_written"),
  requestId: RequestId,
  id: HandoffId,
  result: HandoffWriteResult,
});
export type HandoffWrittenMessage = z.infer<typeof HandoffWrittenMessage>;

const PatchBase64 = z
  .string()
  .max(Math.ceil(HANDOFF_PATCH_MAX / 3) * 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const HandoffCodeMessage = z.object({
  type: z.literal("handoff_code"),
  requestId: RequestId,
  code: HandoffCode.omit({ sha256: true }),
  patch: PatchBase64.optional(),
});
export type HandoffCodeMessage = z.infer<typeof HandoffCodeMessage>;

export const IngestClientMessage = z.discriminatedUnion("type", [
  PublishMessage,
  HandoffWrittenMessage,
  HandoffCodeMessage,
]);
export type IngestClientMessage = z.infer<typeof IngestClientMessage>;

export const AckMessage = z.object({
  type: z.literal("ack"),
  batch: z.number().int().nonnegative(),
  accepted: z.number().int().nonnegative(),
});
export type AckMessage = z.infer<typeof AckMessage>;

export const HandoffOfferMessage = z.object({
  type: z.literal("handoff_offer"),
  handoff: Handoff,
});
export type HandoffOfferMessage = z.infer<typeof HandoffOfferMessage>;

export const HandoffWriteMessage = z.object({
  type: z.literal("handoff_write"),
  requestId: RequestId,
  id: HandoffId,
  folder: z.string().min(1).max(4096).optional(),
});
export type HandoffWriteMessage = z.infer<typeof HandoffWriteMessage>;

export const HandoffCodeRequestMessage = z.object({
  type: z.literal("handoff_code_request"),
  requestId: RequestId,
  sessionId: z.string().min(1).max(256),
});
export type HandoffCodeRequestMessage = z.infer<typeof HandoffCodeRequestMessage>;

export const IngestHelloMessage = z.object({
  type: z.literal("ingest_hello"),
  protocol: z.number().int().positive(),
  app: z.string(),
});
export type IngestHelloMessage = z.infer<typeof IngestHelloMessage>;

export const IngestServerMessage = z.discriminatedUnion("type", [
  IngestHelloMessage,
  AckMessage,
  ErrorMessage,
  HandoffOfferMessage,
  HandoffWriteMessage,
  HandoffCodeRequestMessage,
]);
export type IngestServerMessage = z.infer<typeof IngestServerMessage>;

export function projectName(projectPath: string): string {
  const parts = projectPath.split(/[\\/]+/).filter((p) => p !== "");
  return parts.at(-1) ?? projectPath;
}

export const LocalVaultStatus = z.object({
  version: z.literal(1),
  connected: z.boolean(),
  vault: z.string().optional(),
  source: z.enum(["chosen", "keegan", "none"]),
  graph: z.boolean(),
  projects: z.number().int().nonnegative(),
});
export type LocalVaultStatus = z.infer<typeof LocalVaultStatus>;
