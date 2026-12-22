import { z } from "zod";
import { AgentId } from "../event.js";
import { TouchedFile } from "../files/schema.js";
import { NoteFile, NoteId } from "../notes/schema.js";

export const HANDOFF_ID_PATTERN = /^h[0-9a-z]{10}$/;
export const HandoffId = z.string().regex(HANDOFF_ID_PATTERN);
export type HandoffId = z.infer<typeof HandoffId>;

export const HANDOFF_MARKDOWN_MAX = 256 * 1024;
export const HandoffKind = z.enum(["full", "snippet", "chat", "note"]);
export type HandoffKind = z.infer<typeof HandoffKind>;

export const HandoffStatus = z.enum(["pending", "accepted", "declined"]);
export type HandoffStatus = z.infer<typeof HandoffStatus>;

export const HandoffSummary = z.object({
  goal: z.string(),
  currentState: z.string(),
  decisions: z.array(z.string()),
  deadEnds: z.array(z.string()),
  openQuestions: z.array(z.string()),
  filesTouched: z.array(TouchedFile),
  nextSteps: z.array(z.string()),
});
export type HandoffSummary = z.infer<typeof HandoffSummary>;

export const HandoffParty = z.object({
  sessionId: z.string().min(1),
  user: z.string().optional(),
  agent: AgentId,
  repoId: z.string().nullable(),
  branch: z.string().nullable(),
  daemon: z.string().max(64).optional(),
});
export type HandoffParty = z.infer<typeof HandoffParty>;

export const HANDOFF_PATCH_MAX = 5 * 1024 * 1024;
export const HANDOFF_NOTE_MAX = 500;

export const CommitId = z.string().regex(/^[0-9a-f]{40,64}$/);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const RepoPath = z.string().max(4096);

export const SkippedFile = z.object({ path: RepoPath, reason: z.string().max(200) });
export type SkippedFile = z.infer<typeof SkippedFile>;

export const HandoffCode = z.object({
  state: z.enum(["attached", "unavailable"]),
  sha256: Sha256.optional(),
  bytes: z.number().int().nonnegative().optional(),
  base: CommitId.optional(),
  branch: z.string().max(256).nullable().optional(),
  files: z.array(RepoPath).max(10_000).optional(),
  skipped: z.array(SkippedFile).max(10_000).optional(),
  redacted: z.array(RepoPath).max(10_000).optional(),
  reason: z.string().max(500).optional(),
});
export type HandoffCode = z.infer<typeof HandoffCode>;

export const HandoffApply = z.object({
  available: z.boolean(),
  reason: z.string().max(500).optional(),
});
export type HandoffApply = z.infer<typeof HandoffApply>;

export const HandoffDelivery = z.object({
  folder: z.string().min(1).max(4096),
  path: z.string().min(1).max(4096),
  apply: HandoffApply,
});
export type HandoffDelivery = z.infer<typeof HandoffDelivery>;

export const Handoff = z.object({
  id: HandoffId,
  kind: HandoffKind,
  status: HandoffStatus,
  sender: z.string().min(1).max(64),
  from: HandoffParty,
  to: HandoffParty,
  markdown: z.string().max(HANDOFF_MARKDOWN_MAX),
  attachments: z.array(NoteFile).optional(),
  code: HandoffCode.optional(),
  note: z.string().max(HANDOFF_NOTE_MAX).optional(),
  delivery: HandoffDelivery.optional(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type Handoff = z.infer<typeof Handoff>;

export const HandoffDraftRequest = z.object({
  kind: HandoffKind,
  fromSessionId: z.string().min(1),
  toSessionId: z.string().min(1),
  eventId: z.string().min(1).optional(),
  noteId: NoteId.optional(),
  sender: z.string().trim().min(1).max(64).optional(),
});
export type HandoffDraftRequest = z.infer<typeof HandoffDraftRequest>;

export const HandoffDraft = z.object({
  markdown: z.string(),
  summary: HandoffSummary.optional(),
  summarizer: z.enum(["model", "heuristic", "none"]),
  warning: z.string().optional(),
  canAttachCode: z.boolean().optional(),
});
export type HandoffDraft = z.infer<typeof HandoffDraft>;

export const HandoffCreate = HandoffDraftRequest.omit({ sender: true }).extend({
  markdown: z.string().min(1).max(HANDOFF_MARKDOWN_MAX),
  sender: z.string().trim().min(1).max(64),
  attachCode: z.boolean().optional(),
});
export type HandoffCreate = z.infer<typeof HandoffCreate>;

export const HandoffAcceptRequest = z.object({
  folder: z.string().trim().min(1).max(4096).optional(),
});
export type HandoffAcceptRequest = z.infer<typeof HandoffAcceptRequest>;

export const HandoffDeclineRequest = z.object({
  note: z.string().trim().max(HANDOFF_NOTE_MAX).optional(),
});
export type HandoffDeclineRequest = z.infer<typeof HandoffDeclineRequest>;

export const HandoffAnswerError = z.object({
  error: z.string(),
  needFolder: z.boolean().optional(),
});
export type HandoffAnswerError = z.infer<typeof HandoffAnswerError>;

export const HandoffView = z.object({
  handoff: Handoff,
  canAnswer: z.boolean(),
  why: z.string().optional(),
});
export type HandoffView = z.infer<typeof HandoffView>;

export const HandoffResponse = z.object({ handoff: Handoff });
export type HandoffResponse = z.infer<typeof HandoffResponse>;

export const HandoffsResponse = z.object({ handoffs: z.array(Handoff) });
export type HandoffsResponse = z.infer<typeof HandoffsResponse>;
