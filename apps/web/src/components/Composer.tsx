import { createContext, useCallback, useContext, useState } from "react";
import { batonFetch } from "../lib/mcp-app.js";
import { appendAttachedPaths } from "../lib/picker.js";
import { AttachButton, AttachedPaths } from "./AttachBar.js";

export type Conversation = {
  id: string;
  title: string;
  model: string;
  effort: string;
  state: "running" | "ready" | "waiting" | "failed";
};
export const Conversations = createContext<Conversation[]>([]);
export function useConversation(id: string) {
  return useContext(Conversations).find((run) => `santaro-orchestrator:${run.id}` === id);
}

export function Composer({ run, onStarted }: { run?: Conversation; onStarted?(id: string): void }) {
  const [message, setMessage] = useState("");
  const [attachedPaths, setAttachedPaths] = useState<string[]>([]);
  const [model, setModel] = useState(run?.model ?? "sonnet");
  const [effort, setEffort] = useState(run?.effort ?? "medium");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const busy = pending || run?.state === "running";
  const handleAddPaths = useCallback((newPaths: string[]) => {
    setAttachedPaths((prev) => {
      const seen = new Set(prev);
      const added = newPaths.filter((p) => p && !seen.has(p));
      return added.length > 0 ? [...prev, ...added] : prev;
    });
  }, []);
  const handleRemovePath = useCallback((target: string) => {
    setAttachedPaths((prev) => prev.filter((p) => p !== target));
  }, []);
  async function send() {
    if (!message.trim() || busy) return;
    setPending(true);
    setError("");
    try {
      const fullMessage = appendAttachedPaths(message, attachedPaths);
      const response = await batonFetch("/local/delegation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: fullMessage, model, effort, session: run?.id }),
      });
      if (!response.ok) throw new Error((await response.json()).error ?? "Could not send message.");
      if (onStarted) onStarted((await response.json()).id);
      setMessage("");
      setAttachedPaths([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach Baton.");
    } finally {
      setPending(false);
    }
  }
  const label = run
    ? run.state === "waiting"
      ? "Answer the orchestrator"
      : "Send a follow-up"
    : "Delegate a task";
  return (
    <form
      className="delegation"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <label>
        <span className="terminal-label">
          <b aria-hidden>›_</b> {run ? "Conversation" : "Santaro orchestrator"}
        </span>
        <textarea
          aria-label={label}
          placeholder={`${label}…`}
          rows={2}
          maxLength={32000}
          value={message}
          disabled={pending}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
      </label>
      <AttachedPaths paths={attachedPaths} disabled={pending} onRemovePath={handleRemovePath} />
      <div className="delegation-controls">
        <AttachButton disabled={pending} onAddPaths={handleAddPaths} />
        {run ? (
          <small>
            {run.model} · {run.effort} · {run.state}
          </small>
        ) : (
          <>
            <select
              aria-label="Orchestrator model"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            >
              <option value="sonnet">Claude Sonnet</option>
              <option value="opus">Claude Opus</option>
            </select>
            <select
              aria-label="Reasoning effort"
              value={effort}
              onChange={(e) => setEffort(e.target.value)}
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </>
        )}
        <button
          type="submit"
          className="send-turn"
          aria-label={label}
          disabled={busy || !message.trim()}
        >
          ↑
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
    </form>
  );
}
