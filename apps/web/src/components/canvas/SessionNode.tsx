import type { DomainLabel } from "@baton/core";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { useState } from "react";
import type { CanvasCard } from "../../lib/canvas-model.js";
import {
  type HandoffDrag,
  isHandoffDrag,
  readHandoffDrag,
  SESSION_DRAG_TYPE,
  setHandoffDrag,
} from "../../lib/drag.js";
import type { FlowDirection } from "../../lib/flow.js";
import { formatAgo, isLive } from "../../lib/time.js";
import { AgentIcon, agentLabel } from "../AgentIcon.js";
import { useConversation } from "../Composer.js";
import { LiveDot } from "../LiveDot.js";
import { ContractCaution } from "./ContractCaution.js";
import { DomainChip } from "./DomainChip.js";

export type SessionNodeData = {
  card: CanvasCard;
  flow: FlowDirection;
  now: number;
  open: boolean;
  onOpen(sessionId: string): void;
  onRemove(sessionId: string): void;
  onDomain(sessionId: string, label: DomainLabel | null): void;
  shareable?: boolean | undefined;
  onHandoff(drag: HandoffDrag, toSessionId: string): void;
  onToggle?: ((sessionId: string) => void) | undefined;
};
const CATEGORY_LABELS: Record<string, string> = {
  boilerplate_or_feature: "Implementation",
  research_architecture_or_review: "Research & review",
  complex_bugfix_or_debugging: "Debugging",
  general: "General work",
};

export type SessionNodeType = Node<SessionNodeData, "session">;

export function SessionNode({ data }: NodeProps<SessionNodeType>) {
  const { card, now, open } = data;
  const s = card.session;
  const run = useConversation(s.sessionId);
  const live = isLive(s.lastActivity, now);
  const user = s.user ?? s.source ?? "local";
  const [target, setTarget] = useState(false);
  const sideways = data.flow === "left-to-right";
  const failed = s.santaro?.failed || run?.state === "failed";
  const nested = s.santaro?.role === "subagent" && (s.santaro.depth ?? 1) > 1;
  return (
    <article
      className={`scard is-role-${s.santaro?.role ?? "session"}${nested ? " is-nested" : ""}${failed ? " is-failed" : ""}${run?.state === "waiting" ? " needs-input" : ""}${open ? " is-open" : ""}${target ? " is-drop-target" : ""}`}
      data-baton-session={s.sessionId}
      aria-label={`Session ${s.projectName}`}
      title={s.projectPath}
      onDragOver={(e) => {
        if (!isHandoffDrag(e.dataTransfer)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        setTarget(true);
      }}
      onDragLeave={() => setTarget(false)}
      onDrop={(e) => {
        setTarget(false);
        const drag = readHandoffDrag(e.dataTransfer);
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        if (drag.sessionId !== s.sessionId) data.onHandoff(drag, s.sessionId);
      }}
    >
      <Handle
        type="target"
        position={sideways ? Position.Left : Position.Top}
        className="scard-handle"
      />
      <Handle
        type="source"
        position={sideways ? Position.Right : Position.Bottom}
        className="scard-handle"
      />
      <header className="scard-head">
        <span className="scard-chevron" aria-hidden>
          ▾
        </span>
        <button
          type="button"
          className="scard-grip nodrag"
          draggable
          tabIndex={-1}
          aria-label={
            data.shareable
              ? "Drag to Team Sessions to share"
              : "Drag onto another card to hand this session off"
          }
          title={
            data.shareable
              ? "Drag to Team Sessions to share"
              : "Drag onto another card to hand this session off"
          }
          onDragStart={(e) => {
            e.stopPropagation();
            if (data.shareable) {
              e.dataTransfer.setData(SESSION_DRAG_TYPE, s.sessionId);
              e.dataTransfer.effectAllowed = "copy";
            }
            setHandoffDrag(e.dataTransfer, { kind: "full", sessionId: s.sessionId });
          }}
        >
          ⠿
        </button>
        <LiveDot live={live} />
        <span className="scard-user">{user}</span>
        <span className="agent-badge" title={agentLabel(s.agent)}>
          <AgentIcon agent={s.agent} />
          {agentLabel(s.agent)}
        </span>
        <button
          type="button"
          className="scard-remove nodrag"
          aria-label="Remove from canvas"
          title="Remove from canvas"
          onClick={(e) => {
            e.stopPropagation();
            data.onRemove(s.sessionId);
          }}
        >
          ×
        </button>
      </header>
      <div className="scard-tags">
        {s.santaro && (
          <span className={`domain-chip is-${s.santaro.role}`}>
            {s.santaro.role === "orchestrator"
              ? "Orchestrator"
              : s.santaro.role === "prompt"
                ? "Prompt"
                : s.santaro.depth && s.santaro.depth > 1
                  ? `Subagent · layer ${s.santaro.depth}`
                  : "Subagent"}
          </span>
        )}
        {s.santaro?.role !== "orchestrator" && s.santaro?.role !== "prompt" && (
          <DomainChip domain={card.domain} onPick={(label) => data.onDomain(s.sessionId, label)} />
        )}
      </div>
      {s.santaro?.role === "subagent" && (
        <div className="scard-work" title={s.projectName}>
          {s.santaro.title ??
            (s.santaro.category ? CATEGORY_LABELS[s.santaro.category] : undefined) ??
            s.projectName}
        </div>
      )}
      {s.santaro?.role === "prompt" && (
        <div className="scard-work">{s.santaro.title ?? s.projectName}</div>
      )}
      {!s.santaro && (
        <div className="scard-branch" title="Branch">
          <span aria-hidden>⎇</span> {s.repo?.branch ?? <span className="is-faint">no branch</span>}
          {s.repo?.relativeCwd ? <span className="scard-cwd"> · {s.repo.relativeCwd}</span> : null}
        </div>
      )}
      {run && <div className="scard-work">{run.title}</div>}
      {card.attached && (
        <button
          type="button"
          className="scard-attached nodrag"
          aria-expanded={card.attached.expanded}
          onClick={(e) => {
            e.stopPropagation();
            data.onToggle?.(s.sessionId);
          }}
        >
          <span aria-hidden>{card.attached.expanded ? "▾" : "▸"}</span> {card.attached.count}{" "}
          delegation{card.attached.count === 1 ? "" : "s"}
        </button>
      )}
      <ContractCaution issues={s.contractIssues} />
      <footer className="scard-foot">
        {run?.state === "running" && <span className="work-pulse">Thinking… </span>}
        {run?.state === "waiting" ? "↳ Awaiting your reply · " : live ? "active " : "last active "}
        {formatAgo(Date.parse(s.lastActivity), now)}
        {s.files && s.files.length > 0
          ? ` · ${s.files.length} file${s.files.length === 1 ? "" : "s"}`
          : ""}
      </footer>
    </article>
  );
}
