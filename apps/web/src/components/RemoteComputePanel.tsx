import { useEffect, useState } from "react";
import { z } from "zod";
import { useLocalPoll } from "../hooks/useLocalSessions.js";
import { batonFetch } from "../lib/mcp-app.js";
import { SharedComputeSettings } from "./SharedComputeSettings.js";

const Identity = z.object({
  machineId: z.string(),
  name: z.string(),
  os: z.string(),
  arch: z.string(),
  fingerprint: z.string(),
});
const PublicPeer = z.object({ identity: Identity, address: z.string(), pairedAt: z.string() });
const RemoteModel = z.object({
  id: z.string(),
  label: z.string(),
  classification: z.enum(["open", "non-open", "unknown"]),
  backend: z.string(),
});
const RemoteTask = z.object({
  id: z.string(),
  direction: z.enum(["incoming", "outgoing"]),
  peerMachineId: z.string(),
  peerName: z.string(),
  requesterMachineId: z.string(),
  requesterAgent: z.string(),
  requesterUser: z.string(),
  modelId: z.string(),
  classification: z.string(),
  workspaceId: z.string(),
  workingDirectory: z.string(),
  promptPreview: z.string(),
  state: z.string(),
  resources: z
    .object({
      metrics: z.array(
        z.object({ id: z.string(), label: z.string(), utilizationPercent: z.number() }),
      ),
    })
    .optional(),
  claims: z
    .object({
      claims: z.array(
        z.object({
          task_id: z.string(),
          path: z.string(),
          mode: z.enum(["write", "read", "intent"]),
          isolated: z.boolean(),
          expires: z.number(),
        }),
      ),
    })
    .optional(),
  approvalExpiresAt: z.number().optional(),
  result: z.string().optional(),
  error: z.string().optional(),
  integration: z.string().optional(),
});
const PendingPairing = z.object({
  id: z.string(),
  direction: z.enum(["incoming", "outgoing"]),
  target: z.object({ name: z.string(), address: z.string(), os: z.string() }),
  acceptedHere: z.boolean(),
  acceptedThere: z.boolean(),
  status: z.string(),
  /** The six digits both screens must show, e.g. "482 913". */
  code: z.string().nullable().optional(),
  peerFingerprint: z.string().nullable().optional(),
  repair: z.boolean().optional(),
});
const RemoteOverview = z.object({
  identity: z.object({ machineId: z.string(), name: z.string(), fingerprint: z.string() }),
  tailnet: z.object({
    running: z.boolean(),
    peers: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        os: z.string(),
        online: z.boolean(),
        addresses: z.array(z.string()),
        runsBaton: z.boolean().nullable().optional(),
      }),
    ),
  }),
  peers: z.object({
    peers: z.array(PublicPeer),
    pending: z.array(PendingPairing),
    audit: z.array(z.unknown()),
  }),
  workspace: z.object({
    configured: z.boolean(),
    ready: z.boolean(),
    id: z.string().optional(),
    error: z.string().optional(),
    mode: z.enum(["admin", "follower", "mounted", "none"]).optional(),
  }),
  listener: z.object({ running: z.boolean(), port: z.number() }),
  models: z.array(RemoteModel),
  tasks: z.array(RemoteTask),
});
const RemoteDisabled = z.object({ enabled: z.literal(false) });
const Capabilities = z.object({ models: z.array(RemoteModel).default([]) });
const ErrorBody = z.object({ error: z.string().optional() });
type RemoteModel = z.infer<typeof RemoteModel>;

async function post(path: string, body?: unknown): Promise<void> {
  const response = await batonFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = ErrorBody.safeParse(await response.json().catch(() => ({})));
  if (!response.ok)
    throw new Error(
      (value.success ? value.data.error : undefined) ?? `Request failed (${response.status}).`,
    );
}

function splitPaths(value: string) {
  return value
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);
}

/** Desktop local-only machine pairing, worker selection, dispatch, and approval UI. */
export function RemoteComputePanel() {
  const raw = useLocalPoll<unknown>("/local/remote", 2000);
  const status = (() => {
    const parsed = RemoteOverview.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  })();
  const [peerId, setPeerId] = useState("");
  const [models, setModels] = useState<RemoteModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [workingDirectory, setWorkingDirectory] = useState("");
  const [files, setFiles] = useState("");
  const [reads, setReads] = useState("");
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [codesMatch, setCodesMatch] = useState<Record<string, boolean>>({});
  const paired = status?.peers.peers ?? [];
  const selectedPeer = paired.find((peer) => peer.identity.machineId === peerId);
  const waitingAddresses = new Set(
    (status?.peers.pending ?? [])
      .filter((item) => item.direction === "outgoing")
      .map((item) => item.target.address),
  );
  // Machines running Baton first; a machine already asked is not offered again.
  const availableForPairing = (status?.tailnet.peers ?? [])
    .filter(
      (peer) =>
        peer.online &&
        peer.addresses.length > 0 &&
        !paired.some((saved) => peer.addresses.includes(saved.address)) &&
        !peer.addresses.some((address) => waitingAddresses.has(address)),
    )
    .sort((a, b) => Number(b.runsBaton === true) - Number(a.runsBaton === true));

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
        const body: unknown = await response.json().catch(() => ({}));
        if (!response.ok) {
          const failure = ErrorBody.safeParse(body);
          throw new Error(
            (failure.success ? failure.data.error : undefined) ??
              "Could not read worker capabilities.",
          );
        }
        const value = Capabilities.parse(body);
        if (controller.signal.aborted) return;
        const choices = value.models;
        setModels(choices);
        setModelId(choices[0]?.id ?? "");
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [peerId]);

  /** Runs a request; resolves true only when it succeeded. */
  async function action(run: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError(undefined);
    try {
      await run();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const settings = (
    <SharedComputeSettings
      peers={paired.map((peer) => ({
        machineId: peer.identity.machineId,
        name: peer.identity.name,
      }))}
      models={status?.models ?? []}
    />
  );
  if (!status) {
    const disabled = RemoteDisabled.safeParse(raw).success;
    return (
      <div className="remote-compute">
        {settings}
        <section className="remote-compute-body">
          <h3>Pair machines</h3>
          {disabled ? (
            <p className="remote-muted">Turn on shared compute to pair machines.</p>
          ) : raw === undefined ? (
            <p className="remote-muted">Loading Network status…</p>
          ) : (
            <p role="alert" className="remote-error">
              Could not read the Network status from the daemon.
            </p>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="remote-compute">
      {settings}
      <h3 className="remote-status">
        <span>{status.tailnet.running ? "Tailscale online" : "Tailscale offline"}</span>
        <span>{status.workspace.ready ? "Workspace ready" : "Workspace not ready"}</span>
      </h3>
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
          Machine {status?.identity.name ?? "…"} · {paired.length} paired · Workspace{" "}
          {status?.workspace.ready
            ? `${status.workspace.mode === "follower" ? "pulled from admin" : status.workspace.mode === "admin" ? "hosted here (admin)" : "mounted"}`
            : (status?.workspace.error ?? "not chosen yet")}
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
                    {peer.runsBaton === true
                      ? " · Baton detected"
                      : peer.runsBaton === false
                        ? " · Baton not detected"
                        : ""}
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
                  {pending.repair ? " · already paired; re-pairing" : ""}
                </span>
                {pending.code ? (
                  <p className="remote-code">
                    Confirm both screens show <strong>{pending.code}</strong>
                  </p>
                ) : null}
                {pending.peerFingerprint ? (
                  <small>Fingerprint {pending.peerFingerprint.slice(0, 16)}…</small>
                ) : null}
              </div>
              {pending.code && (pending.direction === "incoming" || pending.acceptedThere) ? (
                <label>
                  <input
                    type="checkbox"
                    checked={codesMatch[pending.id] === true}
                    onChange={(event) =>
                      setCodesMatch((current) => ({
                        ...current,
                        [pending.id]: event.target.checked,
                      }))
                    }
                  />{" "}
                  The codes match
                </label>
              ) : null}
              {pending.direction === "incoming" ? (
                <>
                  <button
                    type="button"
                    disabled={busy || codesMatch[pending.id] !== true}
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
                  disabled={busy || codesMatch[pending.id] !== true}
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
            ).then((sent) => {
              if (sent) setPrompt("");
            });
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
              placeholder="Repository folder in the workspace, e.g. my-app"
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
                  {task.integration && <p className="remote-muted">{task.integration}</p>}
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
    </div>
  );
}
