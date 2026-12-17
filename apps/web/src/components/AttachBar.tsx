import type { AgentChoiceData } from "@baton/core";
import { useEffect, useRef, useState } from "react";
import { hasDesktopBridge, postPickRequest, subscribePicked } from "../lib/picker.js";
import { AgentCheckboxes } from "./AgentSelection.js";

/** A "+" button that adds files or a folder to the message, like Claude's composer. */
export function AttachButton({
  disabled,
  onAddPaths,
  agentChoices = [],
  selectedAgents = [],
  onToggleAgent,
}: {
  disabled?: boolean;
  onAddPaths: (newPaths: string[], kind: "files" | "folder") => void;
  agentChoices?: AgentChoiceData[];
  selectedAgents?: string[];
  onToggleAgent?(id: string, checked: boolean): void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  useEffect(
    () =>
      subscribePicked((msg) => {
        if (msg.paths.length > 0) onAddPaths(msg.paths, msg.kind);
      }),
    [onAddPaths],
  );
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent | KeyboardEvent) => {
      if (
        event instanceof KeyboardEvent
          ? event.key === "Escape"
          : !root.current?.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  function pick(kind: "files" | "folder") {
    setOpen(false);
    if (hasDesktopBridge() && postPickRequest(kind)) return;
    (kind === "files" ? fileInputRef : folderInputRef).current?.click();
  }

  return (
    <div className="attach" ref={root}>
      <button
        type="button"
        className="attach-plus"
        aria-label="Add files or a folder"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Add files or a folder"
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 3v10M3 8h10" />
        </svg>
      </button>
      {open && (
        <div className="attach-menu" role="menu">
          <div className="attach-submenu">
            <button type="button" role="menuitem" aria-haspopup="menu">
              <span>Select agents</span>
              <span aria-hidden>›</span>
            </button>
            <fieldset className="attach-agent-menu" aria-label="Select agents">
              <AgentCheckboxes
                choices={agentChoices}
                selected={selectedAgents}
                disabled={disabled ?? false}
                onToggle={(id, checked) => {
                  onToggleAgent?.(id, checked);
                }}
              />
            </fieldset>
          </div>
          <button type="button" role="menuitem" onClick={() => pick("files")}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M9 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V6L9 2Z M9 2v4h4" />
            </svg>
            Add files
          </button>
          <button type="button" role="menuitem" onClick={() => pick("folder")}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
            </svg>
            Add folder
          </button>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const names = Array.from(e.target.files ?? [])
            .map((f) => f.name)
            .filter(Boolean);
          if (names.length > 0) onAddPaths(names, "files");
          e.target.value = "";
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        hidden
        {...({ webkitdirectory: "" } as Record<string, string>)}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          const firstRel = files[0]?.webkitRelativePath;
          const folderName = firstRel ? firstRel.split("/")[0] : files[0]?.name;
          if (folderName) onAddPaths([folderName], "folder");
          e.target.value = "";
        }}
      />
    </div>
  );
}

/** The files and folders added to a message, each removable. */
export function AttachedPaths({
  paths,
  disabled,
  onRemovePath,
}: {
  paths: string[];
  disabled?: boolean;
  onRemovePath: (path: string) => void;
}) {
  if (paths.length === 0) return null;
  return (
    <ul className="attach-chips" aria-label="Attached paths">
      {paths.map((p) => (
        <li key={p} className="attach-chip">
          <span title={p}>{p.split(/[\\/]/).filter(Boolean).pop() ?? p}</span>
          <button
            type="button"
            aria-label={`Remove ${p}`}
            disabled={disabled}
            onClick={() => onRemovePath(p)}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}
