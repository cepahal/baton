# Shared compute MVP

## Current architecture

| Area              | Existing implementation                                                                                                   | MVP extension                                                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local sessions    | Baton has a loopback daemon, a private session catalog, and a Shared Sessions canvas.                                     | Remote task events use the existing `santaro-orchestrator:<task UUID>` session ID, so Santaro worker events and Baton remote status share the same session.                                                                       |
| Agent runtime     | Santaro routes structured `route_task` calls to a locally configured backend and owns file claims in its SQLite database. | The worker starts Santaro through the local agentlink MCP registration. Baton does not send provider credentials or run a remote shell command.                                                                                   |
| Machine discovery | Tailscale status is readable locally.                                                                                     | Baton lists online Tailscale peers and binds its separate remote listener to a local Tailscale address only.                                                                                                                      |
| Machine trust     | Browser handoff pairing was already available.                                                                            | A persistent Ed25519 identity and a two-sided local approval protocol establish machine trust. Signed requests are checked against the paired key, recorded Tailscale address, expiry, and one-use nonce.                         |
| Shared files      | Programs use normal local paths.                                                                                          | Both nodes must mount the same SMB workspace and configure the same `BATON_SHARED_WORKSPACE_ID`. Baton checks the mount with create, rename, and read-back operations before dispatch. The model works directly in that mount.    |
| Resource gate     | No remote model start gate existed.                                                                                       | The worker samples its own RAM, CPU, and available NVIDIA GPU metrics. Unknown/non-open models pause above 75% until a local desktop user clicks Yes or No. The gate is checked again immediately before the Santaro task starts. |
| Lock visibility   | Santaro has write/read/intent leases, isolation, renewal, expiry, and recent claim events.                                | Baton sends requested file claims into Santaro and reads the target's existing claims API into remote task state/session events. No second lock table is created.                                                                 |

The daemon persists its machine key, paired peers, and task journal under its normal local state directory. The peers and tasks files are versioned (`remote-peers.json`, `remote-tasks.json`); finished tasks are pruned to the newest 200, and if either file cannot be loaded Baton logs the reason and leaves shared compute off instead of failing to start. A restart marks active work `disconnected`; Baton never resumes a model task automatically. Outgoing task views continue polling after a network interruption and can reconcile with the worker when it returns.

## What is implemented

- Local Tailscale discovery, online status, and peer address validation.
- **Opt-in, from the app.** Open the **Network** tab (desktop viewer or Claude's Baton panel) and tick "Share compute with my paired machines". The choice is saved in `shared-compute.json` in the state folder. `baton start --remote` (or `BATON_REMOTE=1`) still forces it on. While it is off, Baton is localhost-only: no Tailscale listener, and every `/local/remote/*` route but `/local/remote/settings` answers "Shared compute is off".
- **Admin-hosted workspace (recommended, no SMB).** In the same tab choose "This machine is the admin" and pick the folder that holds your repositories, then on every other machine choose "Pull files from an admin machine" and select the admin from the paired machines. Followers work like git clients: for each task the worker pulls a bundle of the task's repository from the admin (`/remote/v1/workspace/pull`, signed, incremental against the mirror's last pull, including the admin's uncommitted edits to tracked files), checks it out in a fresh worktree under its own `workspace-mirror/.baton-tasks/<task>`, runs Santaro there, and sends the result back as a patch (`/remote/v1/workspace/push`). The admin applies it on a new branch `baton/remote-<task>` in a temporary worktree, so its own checkout is never edited; the task shows which branch got the changes, and you merge it like any branch. This follows the OS roadmap's "one isolated workspace per task, record the base commit, submit patches" rule. The workspace ID is derived from the admin's machine ID, so nothing has to be typed on each machine. Untracked files on the admin are not pulled; commit or `git add` them first.
- **Orchestrators use the network.** While the Network tab is on, every orchestrator Baton launches also gets the `baton_network` MCP server (`packages/daemon/dist/network-mcp.js`, stdio, talking only to this machine's daemon on 127.0.0.1): `network_workers` lists paired machines with their agents and local models tagged strong/weak, `network_route_task` sends a task, `network_wait` collects results, `network_cancel` stops one. Each worker offers `remote:local`, its own local model through Santaro's `run_local`, next to its installed CLI agents.
- The task form's "Workspace folder" is the repository folder relative to the admin's workspace folder (for example `my-app` or `my-app/packages/api`).
- A Tailscale-interface-only HTTP listener, default TCP port `7778`. It binds as soon as Tailscale is running and exposes a Tailscale address, even if Tailscale connects after Baton started, and it rebinds when that address changes. Tailscale and the shared workspace are probed in the background (never in a request), so a dropped SMB share or a slow `tailscale` call cannot hang the daemon.
- Unauthenticated `GET /remote/v1/hello` returns only `{ "baton": true, "protocol": 1 }` to Tailscale sources, so the pairing list can mark which Tailscale machines run Baton. `POST /remote/v1/pair/request` is rate-limited per source address (5 per minute) and at most 16 requests may wait at once.
- Two-sided machine pairing with a **comparison code**: both screens show the same six digits (for example `482 913`, derived from both public keys and the request challenge) plus the peer's fingerprint, and Accept / Approve stay disabled until you tick "The codes match". The target accepts locally, then the initiator must also approve locally (the initiator's code appears once the target has accepted). Either side can decline. A new incoming request also raises an OS notification. Peers with an outgoing request still waiting are hidden from the "Request pairing" list.
- Revoking is reliable: a signed revoke notice is queued and retried automatically until the other machine is reachable. If a machine that still thinks it is paired (it was offline when it was revoked) sends a new request, it becomes a "re-pair" request that needs local approval instead of being rejected.
- Reconnecting is automatic: the Tailscale node ID is stored at pairing time, and when a paired machine's Tailscale address changes Baton follows it. Used request nonces are stored in the peers file, so replay protection survives a restart; clocks may differ by up to 120 seconds either way, and a rejection reports the measured skew.
- Signed, expiring request/response envelopes with Ed25519 fingerprints and replay tracking.
- Worker capabilities fetched from the paired target. The current Santaro bridge offers its configured default for the Claude Code, Codex and Antigravity backends `santaro-router models` lists on the worker, plus each listed Claude Code and Codex model. It does not offer Cursor, Amp or OpenCode. Santaro chooses the concrete configured model; Baton cannot force a per-variant Haiku/Sonnet/etc. through the current `route_task` schema.
- Structured task dispatch with an absolute shared-workspace-relative directory and Santaro `files`, `reads`, and `intents` claims. Empty `files` means Santaro's existing default whole-directory claim.
- Worker resource metrics, approval state, task state, result, and the worker Santaro claims are included in the local remote task panel and its session events. Task states include checking, waiting for local approval, queued, starting, running, complete, failed, cancelled, denied, and disconnected.
- Target-local Yes/No buttons are available only through the target's loopback Baton UI. The remote protocol has no approval endpoint.
- The remote-compute panel is its own **Network** tab, in the desktop viewer and in Claude's Baton panel. The panel reaches the daemon's whitelisted `/local/{remote,graph,vault,santaro/claims}` routes through Santaro's `baton_sync_state` tool (`action: "local"`), so pairing, settings, dispatch and approvals all work there without a terminal.
- The SMB setup below is the legacy "Every machine mounts the same network share" mode; skip it when you use an admin machine.

## Requirements and setup

### Tailscale

Install and sign in to Tailscale on both computers. Confirm `tailscale status` shows the intended peer online. Baton uses the Tailscale IP shown by `tailscale status --json`; it does not configure Tailscale or alter host firewalls.

Merge a narrow grant into the tailnet policy. For example, assign `tag:baton-node` only to the two approved devices, and use a separate `tag:baton-share-host` on the SMB host:

```json
{
  "tagOwners": {
    "tag:baton-node": ["autogroup:admin"],
    "tag:baton-share-host": ["autogroup:admin"]
  },
  "grants": [
    {
      "src": ["tag:baton-node"],
      "dst": ["tag:baton-node"],
      "ip": ["tcp:7778"]
    },
    {
      "src": ["tag:baton-node"],
      "dst": ["tag:baton-share-host"],
      "ip": ["tcp:445"]
    }
  ]
}
```

This is a policy fragment: merge it with the existing policy and check for broad allow rules that would also grant other ports. If machines are shared across tailnets, the share owner must grant tailnet reachability; Baton still requires its own mutual machine pairing. Restrict inbound host firewall rules for TCP `445` to the Tailscale interface/peer addresses and TCP `7778` to authorized tailnet peers. Do not open either service to the public internet.

Tailscale recommends grants for new policies and documents the `src`, `dst`, and `ip` form in its [policy syntax](https://tailscale.com/docs/reference/syntax/policy-file) and [grants reference](https://tailscale.com/docs/reference/syntax/grants).

### Shared SMB workspace

Choose one authoritative directory on the share host, for example `BatonWork`. Use a dedicated account with access to only that directory, disable guest access, and require SMB encryption where supported. Do not share a home directory or mount a copied/synchronized workspace.

**Windows share host (PowerShell as administrator):**

```powershell
$root = 'D:\BatonWork'
$account = "$($env:COMPUTERNAME)\batonshare"
New-Item -ItemType Directory -Force -Path $root
$password = Read-Host 'Password for the dedicated Baton share account' -AsSecureString
New-LocalUser -Name 'batonshare' -Password $password -Description 'Baton shared workspace only'
icacls $root /inheritance:r /grant "$account`:(OI)(CI)M" 'BUILTIN\Administrators:(OI)(CI)F'
New-SmbShare -Name 'BatonWork' -Path $root -ChangeAccess $account -EncryptData $true -FolderEnumerationMode AccessBased
```

Review Windows Defender Firewall's existing File and Printer Sharing rules. Keep TCP `445` reachable only through Tailscale and from the selected peer set. On each Windows client, map the same share using the dedicated account:

```powershell
New-PSDrive -Name B -PSProvider FileSystem -Root '\\100.x.y.z\BatonWork' -Credential (Get-Credential) -Persist
```

**macOS share host:** In System Settings → General → Sharing → File Sharing, add only the workspace directory, disable guest access, enable SMB, grant Read & Write only to a sharing-only account, and enable “Only allow SMB encrypted connections” in that folder's Advanced Options. Apple's [File Sharing guide](https://support.apple.com/guide/mac-help/set-up-file-sharing-on-mac-mh17131/mac) describes these controls. Mount it on each client with a prompt for the password:

```sh
mkdir -p "$HOME/Volumes/BatonWork"
mount_smbfs //batonshare@share-host.example.ts.net/BatonWork "$HOME/Volumes/BatonWork"
```

**Linux Samba share host:** Create a dedicated OS account and directory, add an SMB password with `sudo smbpasswd -a batonshare`, and configure only the designated share. Example `smb.conf` fragment:

```ini
[global]
   server min protocol = SMB3
   server smb encrypt = if_required

[BatonWork]
   path = /srv/baton-work
   valid users = batonshare
   read only = no
   server smb encrypt = required
```

Run `sudo testparm` before restarting Samba. Restrict TCP `445` at the host firewall to the Tailscale interface/peer set. On Linux clients, create a root-only credentials file with `username=batonshare` and the password, then mount the share:

```sh
sudo install -m 600 /dev/null /root/.smb-batonwork
sudoedit /root/.smb-batonwork
sudo mkdir -p /mnt/baton-work
sudo mount -t cifs //100.x.y.z/BatonWork /mnt/baton-work \
  -o credentials=/root/.smb-batonwork,vers=3.1.1,seal
```

The Samba manual documents per-share `server smb encrypt = required`; Microsoft's [SMB encryption guide](https://learn.microsoft.com/en-us/windows-server/storage/file-server/smb-feature-descriptions) documents Windows SMB 3 encryption and Microsoft's [share cmdlet](https://learn.microsoft.com/powershell/module/smbshare/new-smbshare) documents `-EncryptData`.

### Configure and start Baton on each computer

Build/install Baton and Santaro for the supported OS. In a Baton checkout:

```sh
pnpm install
pnpm build
```

Set these values on **both** machines before starting the daemon:

```text
BATON_SHARED_WORKSPACE_ROOT=<this computer's mount path>
BATON_SHARED_WORKSPACE_ID=baton-workspace-1
BATON_REMOTE_PORT=7778
```

The root paths may differ (`B:\BatonWork`, `/Volumes/BatonWork`, `/mnt/baton-work`), but the workspace ID must match exactly. Classification is configured on the worker with JSON keys `remote:claude-code`, `remote:codex`, `remote:antigravity`, or `remote:local`, for example:

```text
BATON_MODEL_CLASSIFICATIONS={"remote:codex":"non-open","remote:local":"open"}
```

Unknown classifications are gated as non-open. Provider names do not set openness. Keep Santaro's CLI credentials and model runtimes on the worker. Start Santaro once so it registers in agentlink, then start Baton:

```sh
baton start --remote
```

For a checkout without a global install, run `pnpm baton start`. Baton serves its desktop viewer at `http://127.0.0.1:7777/` by default and registers the built MCP App sidebar with Santaro through agentlink. The MCP App uses the host's integrated app surface; if it is opened through a generic browser URL instead, that is a host/client configuration issue. The embedded version has no delegation prompt box.

### Pair and dispatch

1. Open the local viewer on both machines and expand **Remote compute** in **Team Sessions**.
2. On A, request pairing with B (machines marked "Baton detected" run Baton). B gets a notification. Confirm both screens show the same six-digit code, tick **The codes match** on B, and click **Accept here**.
3. On A, confirm the code and fingerprint again, tick **The codes match**, and click **Approve pairing here**. Both machines should then list each other as paired.
4. On A, select B as the paired worker. Baton fetches B's installed Santaro-compatible backends and verified workspace status.
5. Choose a model, set the shared workspace folder (relative to the configured root; `.` means the root), add files/reads if known, describe the task, and send it.
6. The task and its Santaro worker activity appear in the existing **My Sessions** canvas on each local Baton UI. The remote panel shows state, resources, claims, result, and errors. If the share is truly mounted, file edits are immediately visible from both computers.

If a non-open or unknown model is requested while any measured relevant metric is over 75%, B shows a local approval card with the requesting computer, user/agent, selected model, task, workspace, and actual metrics. Only B's loopback viewer has **Yes, allow once** and **No, deny**. Yes is task-specific and the metrics are sampled again before Santaro starts; a change greater than five percentage points asks for a fresh local decision. The request expires after five minutes. No, timeout, restart, and failed rechecks do not start the model.

## Lock and session limits

The worker routes through its own Santaro SQLite claim coordinator, and Baton reports those live target claims to the requester. This safely coordinates delegated jobs that share that same worker/Santaro database. It is **not yet a cross-machine distributed lock coordinator**: independent Santaro installations on different workers can grant conflicting write claims for the same SMB path, and a local agent that edits the mount outside Santaro can bypass those claims. For the MVP, use one worker machine as the lock owner for a shared workspace, and route all editing tasks for that workspace to it. Read/write/intent leases remain governed by Santaro's existing semantics; Baton does not keep a second lock database.

Remote task events show in the local session canvas. Users can share/publish a local session to an existing team server using the current Baton control. Remote task status is polled and recovered after a transient disconnect; raw model tokens are not streamed continuously. Session task/output history is represented by the task journal and Santaro's local feed. There is no graph machine registry yet.

## Verification and limits

- Unit tests cover exact Tailscale address ranges, mutual pairing, signed-request replay/address checks, workspace traversal and rename verification, strict 75% boundaries, every approval outcome, and the stdio MCP route-task request shape.
- A two-machine Tailscale pair, real SMB mount, real provider process, target approval click, and cross-computer file modification still require a second computer and a mounted share. The available environment only showed one online Tailscale peer and did not establish that it runs Baton; no real cross-machine execution is claimed.
- The worker sampler provides system RAM/CPU and NVIDIA `nvidia-smi` metrics. On macOS available memory counts free, inactive, speculative and purgeable pages from `vm_stat` (`os.freemem()` alone would read an idle Mac as ~95% used). Apple GPU and AMD-specific metrics are not implemented. Tailscale is looked up via `BATON_TAILSCALE_BINARY`, then (macOS) `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `/opt/homebrew/bin/tailscale`, `/usr/local/bin/tailscale`, then `PATH`.
- A Baton identity key is stored as a local owner-only JSON file. OS credential-store/DPAPI/Keychain integration is not implemented.
- Santaro executes its installed CLI under the worker's local user and keeps its credentials on that machine. Baton does not add an OS sandbox around that provider CLI; configure the worker account and share permissions accordingly. No administrator/root launch is added.
- The target model is Santaro's configured backend default, not a specific Claude variant or effort level. The target can return quota/confirmation or provider failures; Baton does not bypass them.
- SMB shares and host firewall policies are deliberately configured by the operator. Baton never creates a share, stores SMB passwords, or disables a firewall.
