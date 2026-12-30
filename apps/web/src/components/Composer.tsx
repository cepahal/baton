import { DelegationOrderResponse } from "@baton/core";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useAgentCatalog } from "../hooks/useAgentCatalog.js";
import { batonFetch } from "../lib/mcp-app.js";
import { appendAttachedPaths } from "../lib/picker.js";
import { AttachButton, AttachedPaths } from "./AttachBar.js";

export type Conversation = {
  id: string;
  handoff?: string | undefined;
  title: string;
  agent?: string | undefined;
  model: string;
  effort: string;
  state: "running" | "ready" | "waiting" | "failed";
  activity?: { text: string } | undefined;
};
export const Conversations = createContext<Conversation[]>([]);
const NEW_COMPOSER_KEY = "baton.new-composer";

function savedNewComposer(): { delegation: boolean; folders: string[] } {
  try {
    if (typeof localStorage === "undefined") return { delegation: false, folders: [] };
    const value = JSON.parse(localStorage.getItem(NEW_COMPOSER_KEY) ?? "{}");
    return {
      delegation: value.delegation === true,
      folders: Array.isArray(value.folders)
        ? value.folders.filter((folder: unknown): folder is string => typeof folder === "string")
        : [],
    };
  } catch {
    return { delegation: false, folders: [] };
  }
}
const isFullPath = (path: string) => /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(path);

export function useConversation(id: string) {
  return useContext(Conversations).find((run) => `santaro-orchestrator:${run.id}` === id);
}

export function Composer({ run, onStarted }: { run?: Conversation; onStarted?(id: string): void }) {
  const [saved] = useState(savedNewComposer);
  const [delegation, setDelegation] = useState(run ? false : saved.delegation);
  const [folders, setFolders] = useState<string[]>(run ? [] : saved.folders);
  const [delegationOrder, setDelegationOrder] = useState<string[]>([]);
  const delegating = !run && delegation;
  const folder = delegating ? (folders.at(-1) ?? "") : "";
  const needsFolder = delegating && !folder;
  const [files, setFiles] = useState("");
  const [reads, setReads] = useState("");
  const [test, setTest] = useState("");
  const [message, setMessage] = useState("");
  const [attachedPaths, setAttachedPaths] = useState<string[]>([]);
  const [effort, setEffort] = useState(run?.effort ?? "medium");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [fieldsFolder, setFieldsFolder] = useState(folder);
  if (fieldsFolder !== folder) {
    setFieldsFolder(folder);
    setFiles("");
    setReads("");
    setTest("");
    setError("");
  }
  const { catalog, error: agentError } = useAgentCatalog();
  const runChoice = catalog?.available.find(
    (choice) => choice.backend === run?.agent && (choice.model ?? "default") === run?.model,
  );
  const orderedChoice = catalog?.available.find(
    (choice) => choice.id === delegationOrder[0] && choice.available !== false,
  );
  const currentChoice = run ? runChoice : orderedChoice;
  const busy = pending || run?.state === "running";
  useEffect(() => {
    if (run) return;
    localStorage.setItem(NEW_COMPOSER_KEY, JSON.stringify({ delegation, folders }));
  }, [delegation, folders, run]);
  useEffect(() => {
    if (run) return;
    void batonFetch("/local/delegation-order", { cache: "no-store" })
      .then(async (response) => {
        if (response.ok)
          setDelegationOrder(DelegationOrderResponse.parse(await response.json()).order);
      })
      .catch(() => {});
  }, [run]);
  useEffect(() => {
    if (!run && currentChoice && !currentChoice.efforts.includes(effort)) {
      setEffort(currentChoice.efforts[0] ?? "default");
    }
  }, [currentChoice, effort, run]);
  const handleAddPaths = useCallback(
    (newPaths: string[], kind: "files" | "folder") => {
      if (kind === "folder") {
        setFolders((prev) =>
          delegating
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
    [delegating],
  );
  const handleRemovePath = useCallback((target: string) => {
    setFolders((prev) => prev.filter((p) => p !== target));
    setAttachedPaths((prev) => prev.filter((p) => p !== target));
  }, []);
  async function send() {
    if (!message.trim() || busy || needsFolder || (!run && !delegating && !currentChoice)) return;
    setPending(true);
    setError("");
    try {
      if (!run) {
        if (delegating && !isFullPath(folder))
          throw new Error("Select the project folder in Baton Desktop to provide its full path.");
        const support = await batonFetch("/local/delegation-order", { cache: "no-store" });
        if (!support.ok || support.headers.get("X-Baton-Composer") !== "1")
          throw new Error("Update the Baton daemon to use the new prompt modes. No task was sent.");
      }
      const fullMessage = appendAttachedPaths(
        message,
        delegating ? attachedPaths : [...new Set([...folders, ...attachedPaths])],
      );
      const directory = folders.filter(isFullPath).at(-1);
      const response = await batonFetch("/local/delegation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: fullMessage,
          ...(!run && !delegating ? { orchestratorOnly: true, directory } : {}),
          project: delegating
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
      if (!run) localStorage.removeItem(NEW_COMPOSER_KEY);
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
    : delegating
      ? "Delegate a task"
      : "Message the orchestrator";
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
          {run ? "Conversation" : delegating ? "Project delegation" : "Orchestrator only"}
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
              Uses Settings → Delegation order. Workers edit this folder, so only choose a trusted
              project.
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
          ...new Set([...(delegating ? (folder ? [folder] : []) : folders), ...attachedPaths]),
        ]}
        disabled={pending}
        onRemovePath={handleRemovePath}
      />
      <div className="delegation-controls">
        <AttachButton
          disabled={pending}
          onAddPaths={handleAddPaths}
          delegation={delegating}
          {...(!run
            ? {
                onDelegationChange: (value: boolean) => {
                  setDelegation(value);
                  setError("");
                },
              }
            : {})}
        />
        {delegating ? (
          <small>
            {needsFolder
              ? "Choose a project folder with +"
              : delegationOrder.length === 1
                ? "Delegation · Qwen picks the workers"
                : "Delegation · your flow"}
          </small>
        ) : run ? (
          <small>
            {runChoice?.label ?? run.model} · {run.effort} · {run.state}
            {run.handoff &&
              ` · ${catalog?.available.find((choice) => choice.id === run.handoff)?.label ?? run.handoff} takes over next turn`}
          </small>
        ) : (
          <>
            <small>
              {currentChoice ? `${currentChoice.label} only` : "Set delegation order in Settings"}
            </small>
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
            busy || !message.trim() || needsFolder || (!run && !delegating && !currentChoice)
          }
        >
          ↑
        </button>
      </div>
      {(error || agentError) && <small role="alert">{error || agentError}</small>}
    </form>
  );
}
