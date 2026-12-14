import type { Note, SessionInfo } from "@baton/core";
import { useContext, useState } from "react";
import { SESSION_DRAG_TYPE } from "../lib/drag.js";
import { batonFetch } from "../lib/mcp-app.js";
import { randomNoteColor } from "../lib/notes-api.js";
import { isLive } from "../lib/time.js";
import { Conversations } from "./Composer.js";
import { LiveDot } from "./LiveDot.js";

export function TeamSessionList({
  sessions,
  now,
  onOpen,
  onHandoff,
}: {
  sessions: readonly SessionInfo[];
  now: number;
  onOpen(id: string): void;
  onHandoff(from: string, to: string): void;
}) {
  const conversations = useContext(Conversations);
  const runs = new Map(conversations.map((run) => [`santaro-orchestrator:${run.id}`, run]));
  return (
    <ul className="mcp-team-list" aria-label="Team sessions">
      {sessions.map((session) => (
        <li key={session.sessionId}>
          <button
            type="button"
            draggable
            onDragStart={(event) => {
              event.dataTransfer.setData(SESSION_DRAG_TYPE, session.sessionId);
              event.dataTransfer.effectAllowed = "copy";
            }}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) event.preventDefault();
            }}
            onDrop={(event) => {
              const from = event.dataTransfer.getData(SESSION_DRAG_TYPE);
              if (!from || from === session.sessionId) return;
              event.preventDefault();
              onHandoff(from, session.sessionId);
            }}
            onClick={() => onOpen(session.sessionId)}
          >
            <LiveDot live={isLive(session.lastActivity, now)} />
            <span>{runs.get(session.sessionId)?.title || session.projectName || "Session"}</span>
            <small>
              {runs.get(session.sessionId)?.state === "waiting"
                ? "Awaiting your reply"
                : (session.user ?? session.source ?? session.agent)}
            </small>
          </button>
        </li>
      ))}
      {sessions.length === 0 && <li>No team sessions yet.</li>}
    </ul>
  );
}

export function SessionActions({
  session,
  targets,
  notes,
  personal,
  onPreview,
  onShare,
  onHandoff,
}: {
  session: SessionInfo;
  targets: readonly SessionInfo[];
  notes: readonly Note[];
  personal: boolean;
  onPreview(id: string): void;
  onShare?: () => Promise<void>;
  onHandoff(to: string): Promise<void>;
}) {
  const [target, setTarget] = useState("");
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<string>();
  const notesPath = personal ? "/local/notes" : "/notes";
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const candidates = targets.filter((item) => item.sessionId !== session.sessionId);
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Baton could not complete the action.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="mcp-session-actions" aria-label="Session actions">
      <div className="mcp-action-line">
        {onShare && (
          <button type="button" disabled={busy} onClick={() => void act(onShare)}>
            Share to Team
          </button>
        )}
        {candidates.length > 0 && (
          <>
            <select
              aria-label="Handoff to"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">Handoff to…</option>
              {candidates.map((item) => (
                <option value={item.sessionId} key={item.sessionId}>
                  {item.user ?? item.source ?? item.agent} ·{" "}
                  {item.projectName || item.sessionId.slice(0, 8)}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || !candidates.some((item) => item.sessionId === target)}
              onClick={() => void act(() => onHandoff(target))}
            >
              {onShare ? "Share & review" : "Review handoff"}
            </button>
          </>
        )}
      </div>
      <details>
        <summary>Sticky notes ({notes.length})</summary>
        <ul className="mcp-session-notes">
          {notes.map((note) => (
            <li key={note.id}>
              <p>{note.text}</p>
              {personal ? (
                <div className="mcp-action-line">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setEditing(note.id);
                      setText(note.text);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        const result = await batonFetch(`${notesPath}/${note.id}`, {
                          method: "DELETE",
                        });
                        if (!result.ok) throw new Error("Could not remove the note.");
                        if (editing === note.id) {
                          setEditing(undefined);
                          setText("");
                        }
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              ) : (
                <button type="button" onClick={() => onPreview(note.id)}>
                  Open note
                </button>
              )}
            </li>
          ))}
        </ul>
        <div className="mcp-note-editor">
          <textarea
            aria-label="Sticky note"
            placeholder="Write a sticky note…"
            value={text}
            maxLength={20_000}
            onChange={(event) => setText(event.target.value)}
          />
          <button
            type="button"
            disabled={busy || !text.trim()}
            onClick={() => {
              void act(async () => {
                const base = { text: text.trim() };
                const result = await batonFetch(editing ? `${notesPath}/${editing}` : notesPath, {
                  method: editing ? "PATCH" : "POST",
                  body: JSON.stringify(
                    editing
                      ? base
                      : {
                          ...base,
                          sessionId: session.sessionId,
                          x: 100 + (notes.length % 8) * 24,
                          y: 200 + notes.length * 24,
                          color: randomNoteColor(),
                        },
                  ),
                });
                if (!result.ok)
                  throw new Error((await result.json()).error ?? "Could not save the note.");
                setText("");
                setEditing(undefined);
              });
            }}
          >
            {editing ? "Save note" : "Add note"}
          </button>
          {editing && (
            <button
              type="button"
              onClick={() => {
                setEditing(undefined);
                setText("");
              }}
            >
              Cancel edit
            </button>
          )}
        </div>
      </details>
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
