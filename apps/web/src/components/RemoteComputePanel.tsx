import { useEffect, useMemo, useState } from "react";
import { useLocalPoll } from "../hooks/useLocalSessions.js";
import { batonFetch } from "../lib/mcp-app.js";

type PublicPeer = {
  identity: { machineId: string; name: string; os: string; arch: string; fingerprint: string };
  address: string;
  pairedAt: string;
};
type RemoteModel = {
  id: string;
  label: string;
  classification: "open" | "non-open" | "unknown";
  backend: string;
};
type RemoteTask = {
  id: string;
  direction: "incoming" | "outgoing";
  peerMachineId: string;
  peerName: string;
  requesterMachineId: string;
  requesterAgent: string;
  requesterUser: string;
  modelId: string;
  classification: string;
  workspaceId: string;
  workingDirectory: string;
  promptPreview: string;
  state: string;
  resources?: { metrics: Array<{ id: string; label: string; utilizationPercent: number }> };
  claims?: {
    claims: Array<{
      task_id: string;
      path: string;
      mode: "write" | "read" | "intent";
      isolated: boolean;
      expires: number;
    }>;
  };
  approvalExpiresAt?: number;
  result?: string;
  error?: string;
};
type RemoteOverview = {
  identity: { machineId: string; name: string; fingerprint: string };
  tailnet: {
    running: boolean;
    peers: Array<{ id: string; name: string; os: string; online: boolean; addresses: string[] }>;
  };
  peers: {
    peers: PublicPeer[];
    pending: Array<{
      id: string;
      direction: "incoming" | "outgoing";
      target: { name: string; address: string; os: string };
      acceptedHere: boolean;
      acceptedThere: boolean;
      status: string;
    }>;
    audit: unknown[];
  };
  workspace: { configured: boolean; ready: boolean; id?: string; error?: string };
  listener: { running: boolean; port: number };
  models: RemoteModel[];
  tasks: RemoteTask[];
};

async function post<T>(path: string, body?: unknown): Promise<T> {
  const response = await batonFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(value.error ?? `Request failed (${response.status}).`);
  return value;
}

function splitPaths(value: string) {
  return value
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);
}

/** Desktop local-only machine pairing, worker selection, dispatch, and approval UI. */
export function RemoteComputePanel() {
  const status = useLocalPoll<RemoteOverview>("/local/remote", 2000);
  const [peerId, setPeerId] = useState("");
  const [models, setModels] = useState<RemoteModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [workingDirectory, setWorkingDirectory] = useState(".");
  const [files, setFiles] = useState("");
  const [reads, setReads] = useState("");
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const paired = status?.peers.peers ?? [];
  const selectedPeer = paired.find((peer) => peer.identity.machineId === peerId);
  const online = useMemo(
    () => new Set(status?.tailnet.peers.flatMap((peer) => peer.addresses) ?? []),
    [status?.tailnet.peers],
  );
  const availableForPairing = (status?.tailnet.peers ?? []).filter(
    (peer) =>
      peer.online &&
      peer.addresses.some((address) => online.has(address)) &&
      !paired.some((saved) => peer.addresses.includes(saved.address)),
  );

  useEffect(() => {
    if (!peerId) {
      setModels([]);
      setModelId("");
      return;
    }
    const controller = new AbortController();
    void batonFetch("/local/remote/capabilities", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ peerMachineId: peerId }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const value = (await response.json()) as { models?: RemoteModel[]; error?: string };
        if (!response.ok) throw new Error(value.error ?? "Could not read worker capabilities.");
        if (controller.signal.aborted) return;
        const choices = value.models ?? [];
        setModels(choices);
        setModelId(choices[0]?.id ?? "");
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [peerId]);

  async function action(run: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await run();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="remote-compute">
      <summary>
        Remote compute{" "}
        <span>{status?.tailnet.running ? "Tailscale online" : "Tailscale offline"}</span>
        <span>{status?.workspace.ready ? "Workspace ready" : "Workspace not ready"}</span>
      </summary>
      <div className="remote-compute-body">
        {!status?.tailnet.running && (
          <p className="remote-muted">Start Tailscale on this machine to discover workers.</p>
        )}
        {status?.tailnet.running && !status.listener.running && (
          <p className="remote-muted">
            The remote listener is not available. Check Tailscale and port {status.listener.port}.
          </p>
        )}
        <p className="remote-muted">
          Machine {status?.identity.name ?? "…"} · {paired.length} paired · Shared workspace{" "}
          {status?.workspace.ready
            ? status.workspace.id
            : (status?.workspace.error ?? "not configured")}
        </p>

        <div className="remote-pairings">
          <h3>Pair machines</h3>
          {availableForPairing.length > 0 ? (
            <div className="remote-row">
              <select
                aria-label="Tailscale machine to pair"
                id="remote-pair-target"
                defaultValue=""
              >
                <option value="" disabled>
                  Select a Tailscale machine
                </option>
                {availableForPairing.map((peer) => (
                  <option key={peer.id} value={peer.id}>
                    {peer.name} · {peer.os}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const input = document.querySelector<HTMLSelectElement>("#remote-pair-target");
                  if (input?.value)
                    void action(() => post("/local/remote/pair/request", { id: input.value }));
                }}
              >
                Request pairing
              </button>
            </div>
          ) : (
            <p className="remote-muted">No unpaired online Tailscale machines were found.</p>
          )}
          {(status?.peers.pending ?? []).map((pending) => (
            <div className="remote-pending" key={pending.id}>
              <div>
                <strong>{pending.target.name}</strong>
                <span>
                  {pending.direction} · {pending.status.replaceAll("_", " ")} ·{" "}
                  {pending.target.address}
                </span>
              </div>
              {pending.direction === "incoming" ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void action(() => post(`/local/remote/pair/${pending.id}/accept`))
                    }
                  >
                    Accept here
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void action(() => post(`/local/remote/pair/${pending.id}/reject`))
                    }
                  >
                    Decline
                  </button>
                </>
              ) : pending.acceptedThere ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void action(() => post(`/local/remote/pair/${pending.id}/approve`))
                  }
                >
                  Approve pairing here
                </button>
              ) : (
                <span className="remote-muted">Waiting for the other machine's local approval</span>
              )}
            </div>
          ))}
          {paired.map((peer) => (
            <div className="remote-pending" key={peer.identity.machineId}>
              <div>
                <strong>{peer.identity.name}</strong>
                <span>
                  {peer.identity.os} · {peer.address} · fingerprint{" "}
                  {peer.identity.fingerprint.slice(0, 16)}…
                </span>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void action(() => post(`/local/remote/peers/${peer.identity.machineId}/revoke`))
                }
              >
                Revoke
              </button>
            </div>
          ))}
        </div>

        <form
          className="remote-dispatch"
          onSubmit={(event) => {
            event.preventDefault();
            if (!selectedPeer || !status?.workspace.id || !modelId) return;
            void action(() =>
              post("/local/remote/tasks", {
                peerMachineId: selectedPeer.identity.machineId,
                modelId,
                workspaceId: status.workspace.id,
                workingDirectory,
                prompt,
                files: splitPaths(files),
                reads: splitPaths(reads),
                requesterAgent: "Baton desktop",
              }),
            ).then(() => setPrompt(""));
          }}
        >
          <h3>Dispatch to a worker</h3>
          <div className="remote-row">
            <select
              aria-label="Paired worker"
              value={peerId}
              onChange={(event) => setPeerId(event.target.value)}
            >
              <option value="">Select paired worker</option>
              {paired.map((peer) => (
                <option key={peer.identity.machineId} value={peer.identity.machineId}>
                  {peer.identity.name} · {peer.address}
                </option>
              ))}
            </select>
            <select
              aria-label="Worker model"
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
              disabled={!models.length}
            >
              {models.length ? (
                models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label} · {model.classification}
                  </option>
                ))
              ) : (
                <option value="">No models loaded</option>
              )}
            </select>
          </div>
          <label>
            Workspace folder{" "}
            <input
              value={workingDirectory}
              onChange={(event) => setWorkingDirectory(event.target.value)}
              placeholder="."
            />
          </label>
          <label>
            Files to edit{" "}
            <input
              value={files}
              onChange={(event) => setFiles(event.target.value)}
              placeholder="src/file.ts, README.md"
            />
          </label>
          <label>
            Files to read{" "}
            <input
              value={reads}
              onChange={(event) => setReads(event.target.value)}
              placeholder="package.json"
            />
          </label>
          <label>
            Task{" "}
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              maxLength={32000}
              required
              rows={3}
              placeholder="Describe the work for the remote model…"
            />
          </label>
          <button
            type="submit"
            disabled={
              busy || !status?.workspace.ready || !selectedPeer || !modelId || !prompt.trim()
            }
          >
            Send to worker
          </button>
        </form>

        <section className="remote-tasks" aria-label="Remote tasks">
          <h3>Remote tasks</h3>
          {(status?.tasks ?? []).length === 0 ? (
            <p className="remote-muted">No remote tasks yet.</p>
          ) : (
            (status?.tasks ?? [])
              .slice()
              .reverse()
              .map((task) => (
                <article className="remote-task" key={task.id}>
                  <header>
                    <strong>
                      {task.peerName} · {task.modelId}
                    </strong>
                    <span>
                      {task.state.replaceAll("_", " ")} · {task.classification}
                    </span>
                  </header>
                  <p>{task.promptPreview}</p>
                  <small>
                    {task.direction === "incoming" ? "Requested by" : "Worker"}{" "}
                    {task.direction === "incoming"
                      ? `${task.requesterUser} via ${task.requesterAgent}`
                      : task.peerName}{" "}
                    · {task.workingDirectory}
                  </small>
                  {task.resources?.metrics.length ? (
                    <div className="remote-metrics">
                      {task.resources.metrics.map((metric) => (
                        <span key={metric.id}>
                          {metric.label} {metric.utilizationPercent.toFixed(1)}%
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {task.claims?.claims.length ? (
                    <div className="remote-metrics">
                      Locks:{" "}
                      {task.claims.claims
                        .map(
                          (claim) =>
                            `${claim.mode} ${claim.path}${claim.isolated ? " (isolated)" : ""}`,
                        )
                        .join(" · ")}
                    </div>
                  ) : null}
                  {task.state === "waiting_for_local_approval" && task.direction === "incoming" && (
                    <div className="remote-approval">
                      <p>
                        {task.requesterMachineId
                          ? `Request from ${task.requesterUser} on ${task.peerName}`
                          : `Request from ${task.peerName}`}{" "}
                        asks to run {task.modelId} against workspace {task.workspaceId}. This
                        decision is local and applies once.
                      </p>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void action(() =>
                            post(`/local/remote/tasks/${task.id}/approval`, { decision: "yes" }),
                          )
                        }
                      >
                        Yes, allow once
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void action(() =>
                            post(`/local/remote/tasks/${task.id}/approval`, { decision: "no" }),
                          )
                        }
                      >
                        No, deny
                      </button>
                    </div>
                  )}
                  {task.error && <p className="remote-error">{task.error}</p>}
                  {task.result && (
                    <details>
                      <summary>Worker result</summary>
                      <pre>{task.result}</pre>
                    </details>
                  )}
                  {!["completed", "failed", "cancelled", "denied"].includes(task.state) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void action(() => post(`/local/remote/tasks/${task.id}/cancel`))
                      }
                    >
                      Cancel
                    </button>
                  )}
                </article>
              ))
          )}
        </section>
        {error && (
          <p role="alert" className="remote-error">
            {error}
          </p>
        )}
      </div>
    </details>
  );
}
