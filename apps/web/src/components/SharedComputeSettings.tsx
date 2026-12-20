import { useEffect, useState } from "react";
import { z } from "zod";
import { useLocalPoll } from "../hooks/useLocalSessions.js";
import { batonFetch } from "../lib/mcp-app.js";
import { hasDesktopBridge, postPickRequest, subscribePicked } from "../lib/picker.js";

const Settings = z.object({
  enabled: z.boolean(),
  mode: z.enum(["admin", "follower", "mounted"]),
  root: z.string().optional(),
  admin: z.string().optional(),
  workspaceId: z.string().optional(),
  classifications: z.record(z.string(), z.enum(["open", "non-open"])),
});
type Settings = z.infer<typeof Settings>;
const Reply = z.object({ settings: Settings, forced: z.boolean(), running: z.boolean() });

type Peer = { machineId: string; name: string };
type Model = { id: string; label: string; backend: string };

/**
 * Turns shared compute on and sets up the workspace, all from the app:
 * one machine is the admin and holds the files; the others pull from it.
 */
export function SharedComputeSettings({ peers, models }: { peers: Peer[]; models: Model[] }) {
  const raw = useLocalPoll<unknown>("/local/remote/settings", 4000);
  const loaded = Reply.safeParse(raw);
  const [draft, setDraft] = useState<Settings>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const current = draft ?? (loaded.success ? loaded.data.settings : undefined);

  useEffect(
    () =>
      subscribePicked((picked) => {
        const path = picked.paths[0];
        if (path) setDraft((value) => (value ? { ...value, root: path } : value));
      }, "workspace"),
    [],
  );

  if (!loaded.success || !current) return <p className="remote-muted">Loading shared compute…</p>;
  const { forced, running } = loaded.data;
  const edit = (patch: Partial<Settings>) => setDraft({ ...current, ...patch });

  async function save(next: Settings) {
    setBusy(true);
    setError(undefined);
    try {
      const response = await batonFetch("/local/remote/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(next),
      });
      const body = z.object({ error: z.string().optional() }).safeParse(await response.json());
      if (!response.ok) throw new Error((body.success && body.data.error) || "Could not save.");
      setDraft(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const browse = () => {
    if (hasDesktopBridge() && postPickRequest("folder", "workspace")) return;
    const path = window.prompt("Full path to the workspace folder on this machine", current.root);
    if (path?.trim()) edit({ root: path.trim() });
  };

  return (
    <section className="remote-settings" aria-label="Shared compute settings">
      <label className="remote-switch">
        <input
          type="checkbox"
          checked={current.enabled || forced}
          disabled={busy || forced}
          onChange={(event) => void save({ ...current, enabled: event.currentTarget.checked })}
        />
        <strong>Share compute with my paired machines</strong>
        <small>
          {forced
            ? "On (started with --remote)"
            : running
              ? "On · listening on Tailscale only"
              : "Off · Baton stays on 127.0.0.1"}
        </small>
      </label>
      {(current.enabled || forced) && (
        <fieldset className="remote-mode" disabled={busy}>
          <legend>Workspace files</legend>
          <label>
            <input
              type="radio"
              name="remote-mode"
              checked={current.mode === "admin"}
              onChange={() => edit({ mode: "admin" })}
            />
            This machine is the admin: it holds the files
          </label>
          <label>
            <input
              type="radio"
              name="remote-mode"
              checked={current.mode === "follower"}
              onChange={() => edit({ mode: "follower" })}
            />
            Pull files from an admin machine (like git)
          </label>
          <label>
            <input
              type="radio"
              name="remote-mode"
              checked={current.mode === "mounted"}
              onChange={() => edit({ mode: "mounted" })}
            />
            Every machine mounts the same network share
          </label>
          {current.mode !== "follower" && (
            <div className="remote-row">
              <input
                aria-label="Workspace folder"
                placeholder="Folder that holds your repositories"
                value={current.root ?? ""}
                onChange={(event) => edit({ root: event.currentTarget.value })}
              />
              <button type="button" onClick={browse}>
                Browse…
              </button>
            </div>
          )}
          {current.mode === "mounted" && (
            <input
              aria-label="Workspace ID"
              placeholder="Same ID on every machine, e.g. baton-workspace-1"
              value={current.workspaceId ?? ""}
              onChange={(event) => edit({ workspaceId: event.currentTarget.value })}
            />
          )}
          {current.mode === "follower" && (
            <select
              aria-label="Admin machine"
              value={current.admin ?? ""}
              onChange={(event) => edit({ admin: event.currentTarget.value || undefined })}
            >
              <option value="">
                {peers.length
                  ? "Choose the admin machine"
                  : "Pair with the admin machine below first"}
              </option>
              {peers.map((peer) => (
                <option key={peer.machineId} value={peer.machineId}>
                  {peer.name}
                </option>
              ))}
            </select>
          )}
          <p className="remote-muted">
            {current.mode === "admin"
              ? "Workers pull each task's repository from here and send their changes back as a baton/remote-<task> branch. Your checkout is never edited directly."
              : current.mode === "follower"
                ? "Tasks run in a fresh copy pulled from the admin; changes go back to the admin as a branch."
                : "Legacy mode: mount the same SMB share on every machine (see docs/shared-compute-mvp.md)."}
          </p>
          {models.length > 0 && (
            <details className="remote-classes">
              <summary>Model openness</summary>
              <p className="remote-muted">Busy machines ask before running non-open models.</p>
              {models.map((model) => {
                // Each model is its own row: `remote:<backend>:<model>` ids are classified one by
                // one, falling back to the backend-wide `remote:<backend>` setting.
                const key = model.id;
                return (
                  <label key={model.id}>
                    {model.label}
                    <select
                      value={
                        current.classifications[key] ??
                        current.classifications[`remote:${model.backend}`] ??
                        "non-open"
                      }
                      onChange={(event) =>
                        edit({
                          classifications: {
                            ...current.classifications,
                            [key]: event.currentTarget.value === "open" ? "open" : "non-open",
                          },
                        })
                      }
                    >
                      <option value="non-open">non-open</option>
                      <option value="open">open</option>
                    </select>
                  </label>
                );
              })}
            </details>
          )}
          {draft && (
            <button type="button" onClick={() => void save({ ...current, enabled: true })}>
              Save workspace settings
            </button>
          )}
        </fieldset>
      )}
      {error && (
        <p role="alert" className="remote-error">
          {error}
        </p>
      )}
    </section>
  );
}
