import type { AgentChoiceData } from "@baton/core";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useAgentCatalog } from "../hooks/useAgentCatalog.js";
import { batonFetch } from "../lib/mcp-app.js";
import { appendAttachedPaths } from "../lib/picker.js";
import { AttachButton, AttachedPaths } from "./AttachBar.js";

export type Conversation = {
  id: string;
  title: string;
  agent?: string | undefined;
  model: string;
  effort: string;
  state: "running" | "ready" | "waiting" | "failed";
};
export const Conversations = createContext<Conversation[]>([]);
export function useConversation(id: string) {
  return useContext(Conversations).find((run) => `santaro-orchestrator:${run.id}` === id);
}

export function Composer({ run, onStarted }: { run?: Conversation; onStarted?(id: string): void }) {
  const [delegation, setDelegation] = useState(false);
  const [folders, setFolders] = useState<string[]>([]);
  const automatic = !run && delegation;
  const folder = automatic ? (folders.at(-1) ?? "") : "";
  const needsFolder = automatic && !folder;
  useEffect(() => {
    setFiles("");
    setReads("");
    setTest("");
    setError("");
  }, [folder]);
  const [files, setFiles] = useState("");
  const [reads, setReads] = useState("");
  const [test, setTest] = useState("");
  const [message, setMessage] = useState("");
  const [attachedPaths, setAttachedPaths] = useState<string[]>([]);
  const [effort, setEffort] = useState(run?.effort ?? "medium");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const { catalog, error: agentError, update: updateAgents } = useAgentCatalog();
  const runChoice = catalog?.available.find(
    (choice) => choice.backend === run?.agent && (choice.model ?? "default") === run?.model,
  );
  const orchestrator = catalog?.available.find((choice) => choice.id === catalog.orchestrator);
  const currentChoice = run ? runChoice : orchestrator;
  const busy = pending || run?.state === "running";
  useEffect(() => {
    if (!run && currentChoice && !currentChoice.efforts.includes(effort)) {
      setEffort(currentChoice.efforts[0] ?? "default");
    }
  }, [currentChoice, effort, run]);
  const handleAddPaths = useCallback(
    (newPaths: string[], kind: "files" | "folder") => {
      if (kind === "folder") {
        setFolders((prev) =>
          automatic
            ? newPaths.slice(-1)
            : [...prev.filter((p) => !newPaths.includes(p)), ...newPaths],
        );
        return;
      }
      setAttachedPaths((prev) => {
        const seen = new Set(prev);
        const added = newPaths.filter((p) => p && !seen.has(p));
        return added.length > 0 ? [...prev, ...added] : prev;
      });
    },
    [automatic],
  );
  const handleRemovePath = useCallback((target: string) => {
    setFolders((prev) => prev.filter((p) => p !== target));
    setAttachedPaths((prev) => prev.filter((p) => p !== target));
  }, []);
  async function send() {
    if (!message.trim() || busy || needsFolder || (!run && !automatic && !currentChoice)) return;
    setPending(true);
    setError("");
    try {
      if (!run) {
        if (automatic && !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(folder))
          throw new Error("Select the project folder in Baton Desktop to provide its full path.");
        const support = await batonFetch("/local/delegation-order", { cache: "no-store" });
        if (!support.ok || support.headers.get("X-Baton-Composer") !== "1")
          throw new Error("Update the Baton daemon to use the new prompt modes. No task was sent.");
      }
      const fullMessage = appendAttachedPaths(
        message,
        automatic ? attachedPaths : [...new Set([...folders, ...attachedPaths])],
      );
      const response = await batonFetch("/local/delegation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: fullMessage,
          orchestratorOnly: !run && !automatic ? true : undefined,
          project: automatic
            ? {
                directory: folder,
                files: files.trim() || undefined,
                reads: reads.trim() || undefined,
                test: test.trim() || undefined,
              }
            : undefined,
          agent: currentChoice?.backend,
          model: currentChoice?.model ?? "default",
          effort,
          selectedAgents: catalog?.selected ?? [],
          session: run?.id,
        }),
      });
      if (!response.ok) throw new Error((await response.json()).error ?? "Could not send message.");
      if (onStarted) onStarted((await response.json()).id);
      setMessage("");
      setAttachedPaths([]);
      setFolders([]);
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
    : automatic
      ? "Delegate a task"
      : "Message the orchestrator";
  async function toggleAgent(id: string, checked: boolean) {
    if (!catalog) return;
    const selected = checked
      ? [...new Set([...catalog.selected, id])]
      : catalog.selected.filter((item) => item !== id);
    const keep = selected.includes(catalog.orchestrator ?? "") ? catalog.orchestrator : null;
    const replacement =
      keep ??
      catalog.available.find((choice) => choice.canOrchestrate && selected.includes(choice.id))
        ?.id ??
      null;
    try {
      await updateAgents(selected, replacement);
    } catch {
      // The hook keeps the error visible below the controls.
    }
  }
  function changeOrchestrator(id: string) {
    const next = catalog?.available.find((choice) => choice.id === id);
    if (!catalog || !next) return;
    setEffort(next.efforts.includes(effort) ? effort : (next.efforts[0] ?? "default"));
    void updateAgents(catalog.selected, id).catch(() => {});
  }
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
          <b aria-hidden>›_</b>{" "}
          {run ? "Conversation" : automatic ? "Project delegation" : "Santaro orchestrator"}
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
      {folder && (
        <details className="project-options">
          <summary>Project options</summary>
          <div>
            <small>
              Uses Settings → Delegation order. Earlier workers may leave partial edits. Only choose
              a trusted project.
            </small>
            <input
              aria-label="Editable paths"
              placeholder="Edit paths, comma separated"
              value={files}
              onChange={(e) => setFiles(e.target.value)}
            />
            <input
              aria-label="Read-only paths"
              placeholder="Read-only paths"
              value={reads}
              onChange={(e) => setReads(e.target.value)}
            />
            <input
              aria-label="Python test"
              placeholder="Optional test.py in project root"
              value={test}
              onChange={(e) => setTest(e.target.value)}
            />
          </div>
        </details>
      )}
      <AttachedPaths
        paths={[
          ...new Set([...(automatic ? (folder ? [folder] : []) : folders), ...attachedPaths]),
        ]}
        disabled={pending}
        onRemovePath={handleRemovePath}
      />
      <div className="delegation-controls">
        <AttachButton
          disabled={pending}
          onAddPaths={handleAddPaths}
          delegation={automatic}
          {...(!run
            ? {
                onDelegationChange: (value: boolean) => {
                  setDelegation(value);
                  setError("");
                },
              }
            : {})}
          agentChoices={catalog?.available ?? []}
          selectedAgents={catalog?.selected ?? []}
          onToggleAgent={(id, checked) => void toggleAgent(id, checked)}
        />
        {automatic ? (
          <small>
            {needsFolder ? "Choose a project folder with +" : "Delegation · saved order"}
          </small>
        ) : run ? (
          <small>
            {runChoice?.label ?? run.model} · {run.effort} · {run.state}
          </small>
        ) : (
          <>
            <select
              aria-label="Orchestrator agent"
              value={orchestrator?.id ?? ""}
              onChange={(e) => changeOrchestrator(e.target.value)}
              disabled={
                !catalog ||
                catalog.available.filter(
                  (choice) => choice.canOrchestrate && catalog.selected.includes(choice.id),
                ).length === 0
              }
            >
              {catalog?.available
                .filter((choice) => choice.canOrchestrate && catalog.selected.includes(choice.id))
                .map((choice: AgentChoiceData) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.label}
                  </option>
                ))}
            </select>
            <select
              aria-label="Reasoning effort"
              value={effort}
              onChange={(e) => setEffort(e.target.value)}
              disabled={!currentChoice || currentChoice.efforts.length <= 1}
            >
              {(currentChoice?.efforts ?? ["default"]).map((level) => (
                <option key={level} value={level}>
                  {level[0]?.toUpperCase()}
                  {level.slice(1)}
                </option>
              ))}
            </select>
          </>
        )}
        <button
          type="submit"
          className="send-turn"
          aria-label={label}
          disabled={
            busy || !message.trim() || needsFolder || (!run && !automatic && !currentChoice)
          }
        >
          ↑
        </button>
      </div>
      {(error || agentError) && <small role="alert">{error || agentError}</small>}
    </form>
  );
}
