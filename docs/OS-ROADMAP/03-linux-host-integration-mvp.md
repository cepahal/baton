# 3. First Step: Linux Host Integration Layer MVP

**Status:** First implementation plan  
**Recommended base:** Debian 13.8 minimal install for x86_64; Raspberry Pi OS Lite 64-bit for an initial Pi deployment if Pi-specific boot and hardware support are needed.  
**Goal:** Prove the architecture on an ordinary Linux host before building LFS or a custom distribution.

---

## 1. Executive recommendation

Build the first MVP on **Debian 13.8 (Trixie), installed without a desktop environment**.

Why:

- It is the current Debian stable release and supports both amd64 and AArch64.
- It gives you a standard systemd environment and a broad package ecosystem.
- It is predictable enough to debug application architecture without also debugging a custom base system.
- It can run headless through a local console and SSH.
- It is a good reference platform for later LFS and custom-image work.

For a Raspberry Pi, use **Raspberry Pi OS Lite 64-bit** initially if you want the least friction with Pi boot firmware, board support, and peripherals. Keep the services portable so they can also run on Debian ARM64. The Pi can be a coordinator, but do not make it the only development target.

Do not start with Arch, NixOS, Alpine, or LFS for this first integration milestone. They can all be useful in particular roles, but the first objective is to prove the service boundaries, graph model, agent isolation, and event protocol with the least unrelated complexity.

## 2. What the MVP must prove

The first milestone is complete when one Linux machine can:

1. Run a local coordinator service.
2. Accept structured commands through a local API.
3. Register an agent and track its task/workspace.
4. Invoke a Santaro execution adapter.
5. query Keegan for project graph/context information.
6. Create an isolated workspace for each delegated agent.
7. Track file-level read/write claims with expiring leases.
8. Detect overlapping changes and queue integration conflicts.
9. Publish events that a CLI or small web view can display.
10. Recover sensibly after an agent or service crashes.

This is deliberately not yet a full OS, distributed scheduler, or model-training project.

## 3. Host setup

### x86_64 development machine

Install Debian stable from the netinst image. During installation:

- Do not select a desktop environment.
- Select standard system utilities.
- Install SSH server if remote administration is needed.
- Use a normal non-root development account with sudo.
- Enable systemd (the default Debian service manager).
- Use ext4 initially unless you have a clear reason for another filesystem.

After installation, keep the host lean. Install only the toolchain, Git, Rust toolchain, Python/Node runtimes required by the existing projects, SQLite, and diagnostics needed for development.

### Raspberry Pi

Use Raspberry Pi OS Lite 64-bit for the first Pi test if board support and boot reliability are the priority. Run it headless. Do not add a desktop. The Pi should initially host only lightweight coordinator, identity, event, and monitoring services. Use a more capable machine for builds, model execution, and indexing large repositories.

### Why not choose a desktop distro?

A graphical desktop adds little value to the first milestone. The product's primary interface is the native API and CLI; Baton can provide a remote web/PWA view. A desktop can be added later as an optional shell.

## 4. First architecture

```text
                 osctl (CLI)
                     |
             Unix domain socket
                     |
              os-coordinator
              /      |       \
             /       |        \
      Santaro      Keegan    SQLite
      adapter      adapter   metadata
             \       |        /
              \      |       /
             Event stream / audit
                     |
        Workspace + reservation manager
                     |
             Git worktrees initially
                     |
                Linux host
```

The coordinator is the authority for tasks, agents, reservations, and integration state. Santaro executes work. Keegan supplies project/code context. Baton is the user-facing workflow layer and can consume the coordinator's events and task APIs.

## 5. Define the integration contract first

Before writing adapters, agree on the shared concepts and schemas.

### Core identifiers

- `request_id`
- `task_id`
- `agent_id`
- `parent_agent_id`
- `workspace_id`
- `resource_id`
- `reservation_id`
- `event_id`
- `machine_id`

Use opaque stable IDs. Do not make a filesystem path, provider-specific session ID, or Git branch name the universal identifier.

### Core task states

```text
queued
planning
delegating
running
waiting_for_approval
waiting_for_integration
succeeded
failed
cancelled
expired
```

### Core agent states

```text
starting
idle
working
waiting
blocked
integrating
completed
failed
cancelled
```

### Core event envelope

Every event should include:

```json
{
  "schema_version": 1,
  "event_id": "opaque-id",
  "timestamp": "RFC3339 timestamp",
  "event_type": "agent.started",
  "machine_id": "machine-id",
  "task_id": "task-id",
  "agent_id": "agent-id",
  "parent_agent_id": "parent-id-or-null",
  "workspace_id": "workspace-id-or-null",
  "resource_ids": [],
  "payload": {}
}
```

The exact schema can evolve, but version it from the beginning. Events should be append-only and suitable for replaying the UI's state after reconnecting.

## 6. Initial API

Start with a local Unix domain socket and JSON requests. Keep the transport separate from the command schema so remote transport can be added later.

Minimum command groups:

```text
system.status
task.submit
task.status
task.cancel
agent.register
agent.status
agent.list
agent.delegate
workspace.create
workspace.diff
workspace.submit_patch
workspace.integrate
claim.acquire
claim.renew
claim.release
graph.project_context
graph.search
event.subscribe
policy.check
```

The first API should be small and stable. Do not expose arbitrary shell execution as the primary interface. A narrowly scoped process-spawn capability may be necessary for adapters, but it must have explicit arguments, working directory, environment policy, timeout, and output capture.

## 7. Project responsibilities and adapters

### Coordinator

Owns:

- Task and agent registry.
- Parent/child delegation metadata.
- Workspace lifecycle.
- Reservations and leases.
- Conflict and integration queue.
- Event log.
- Policy checks.
- API server.

It should not implement model-provider-specific behavior or duplicate Keegan's code analysis.

### Santaro adapter

The adapter should translate the coordinator's generic task request into Santaro's supported execution interface and normalize results back into events.

Required adapter operations:

- Start execution with task, agent, workspace, and constraints.
- Report provider/session identifiers as metadata, not universal IDs.
- Stream status/output events.
- Cancel execution.
- Return exit state, artifacts, and changed-resource summary where available.

Do not assume an undocumented Santaro API. Inspect its actual current interface and implement the adapter against what it exposes.

### Keegan adapter

The adapter should request project context and graph search from Keegan, then normalize the result into resource IDs and context artifacts.

Initial operations:

- Resolve project root.
- Search for relevant files/symbols.
- Fetch project context.
- Return provenance for each result.
- Report indexing status.

Do not make Keegan the authority for active file reservations. That belongs to the coordinator.

### Baton integration

Baton should consume task, agent, event, approval, and diff APIs. The coordinator remains the source of truth for reservations and resource ownership. The UI must not invent or independently store locks.

## 8. Concurrency: minimum safe implementation

This is one of the highest-priority MVP features because the current delegated-agent hierarchy can fail when agents collide on a file.

### Rule 1: One isolated workspace per agent/task

For Git repositories, use Git worktrees. Record the base commit. For non-Git projects, begin with a workspace adapter that copies the project or uses filesystem snapshots/reflinks where available.

Do not allow two agents to edit the same physical working directory.

### Rule 2: Claims are separate from workspace isolation

Implement file-level claims:

- Many compatible readers.
- One exclusive writer reservation.
- Soft intent for planned targets.
- A lease expiry and heartbeat.
- A base version/hash for writes.

Claims help the coordinator route work and explain conflicts. Workspace isolation prevents direct shared-tree corruption.

### Rule 3: Changes go through integration

When an agent finishes:

1. Capture its diff and changed-resource list.
2. Compare with the base version and other pending patches.
3. Run configured validation/tests.
4. Auto-integrate only if the changes are independent and policy permits.
5. Otherwise queue a conflict with both diffs and affected files.
6. Let agents continue on unrelated work while the conflict waits.
7. Release or expire reservations and clean up the workspace.

A conflict must be a recoverable task state, not a process crash.

### Rule 4: Recover from failures

- Heartbeat active agents.
- Expire stale leases.
- Mark abandoned workspaces.
- Preserve patches and logs after crashes.
- Make cleanup idempotent.
- Detect stale base hashes before integration.
- Provide a manual recovery command.

## 9. Minimal graph layer for the first host

Do not build the full graph filesystem in this milestone. Implement enough graph metadata to support useful project navigation and coordination.

Initial node types:

- Project
- Directory
- File
- Agent
- Task
- Workspace
- Machine

Initial edges:

- Directory `contains` file/directory.
- File `belongs_to` project.
- Agent `working_in` workspace.
- Workspace `derived_from` project/base revision.
- Agent `claims` file/resource.
- Task `delegates_to` agent.
- Task `produces` patch/artifact.

Use SQLite. Start with path + content hash + project identity and add more robust identity/reconciliation as needed. Keegan can provide richer code/symbol relationships.

## 10. Event stream and observability

Build observability before the animated visualization.

Minimum event types:

```text
task.created
task.started
task.completed
task.failed
agent.registered
agent.started
agent.heartbeat
agent.waiting
agent.completed
workspace.created
workspace.changed
claim.requested
claim.granted
claim.renewed
claim.expired
claim.released
patch.submitted
conflict.detected
integration.started
integration.completed
integration.rejected
policy.denied
```

Provide:

- Recent event history.
- Current task and agent state.
- Active claims and expiry.
- Workspace and diff links/paths.
- Error and crash details.
- Correlation from parent task to child agents.

A small terminal dashboard or minimal local web page is enough. The “spider” graph can be added after the event stream and registry are reliable.

## 11. Security baseline

Even for a single-machine prototype:

- Bind the API to a Unix socket with restrictive permissions.
- Do not run all agents as root.
- Give each agent a distinct workspace.
- Separate read/write/execute permissions.
- Keep secrets out of prompts, logs, and indexed content.
- Log all process launches and mutations.
- Validate all API arguments and resource versions.
- Require explicit approval for high-impact operations.
- Treat provider output and model-generated commands as untrusted.
- Ensure cancellation and revocation are real actions, not just UI state changes.

The policy engine can start simple, but its interface should be stable enough to grow into per-agent, per-resource, per-machine policies.

## 12. Suggested repository/service layout

This is a conceptual layout; adapt it to the existing repository boundaries rather than forcing a monorepo.

```text
os-core/
  crates/
    protocol/
    coordinator/
    graph-store/
    workspace-manager/
    reservation-manager/
    event-log/
    policy-engine/
    osctl/
  adapters/
    santaro/
    keegan/
    baton/
  systemd/
    os-coordinator.service
    os-graph-indexer.service
  schemas/
    events/
    commands/
  tests/
    concurrency/
    crash-recovery/
    integration/
```

Rust is a strong choice for the coordinator, protocol, graph service, and CLI. Keep TypeScript for Baton/PWA and Python where it is already useful in Keegan. Do not rewrite existing projects merely to make the stack aesthetically uniform.

## 13. Build order

### Step 0: inspect and document actual project interfaces

- Clone/check out the current Baton, Santaro, and Keegan repositories.
- Identify their real entry points, protocols, dependencies, and current status.
- Write a one-page responsibility map.
- Do not design adapters around guessed APIs.

### Step 1: protocol and coordinator skeleton

- Define IDs, task states, agent states, event envelope, and command schemas.
- Implement Unix socket server and `osctl status`.
- Add SQLite migrations and event persistence.

### Step 2: workspace manager

- Create and delete isolated workspaces.
- Capture base revision and changed files.
- Add diff and patch submission.

### Step 3: reservations and recovery

- Implement read/write claims.
- Add leases, heartbeats, expiry, and cleanup.
- Add stale-version rejection.
- Write concurrency and crash-recovery tests.

### Step 4: Santaro adapter

- Launch one delegated agent in its isolated workspace.
- Stream lifecycle events.
- Support cancellation and result collection.

### Step 5: Keegan adapter

- Fetch project context and graph search results.
- Attach context provenance to tasks.
- Avoid duplicating its indexing engine.

### Step 6: Baton event/UI integration

- Display tasks, delegation tree, agent status, claims, and diffs.
- Add approval and cancellation controls.
- Keep UI state derived from coordinator events.

### Step 7: first end-to-end demo

Run a real multi-agent coding task with at least two agents:

- Agent A changes one part of a project.
- Agent B changes an independent part.
- Both operate in separate workspaces.
- The coordinator integrates both changes.
- Then deliberately create an overlapping edit.
- Confirm the conflict is detected and queued, with both patches preserved and neither agent crashing.
- Restart the coordinator and confirm state recovery.

## 14. Explicitly defer

Do not spend MVP time on:

- A custom kernel.
- A new filesystem format.
- A full graphical desktop.
- A distributed scheduler.
- Distributed memory.
- A custom VPN.
- A local model fine-tune.
- A sophisticated animated graph.
- Automatic merging of arbitrary conflicting code.
- Rewriting Baton, Santaro, and Keegan.

These become meaningful after the host integration layer proves the architecture.

## 15. Distro decision

### Recommended: Debian 13.8 minimal

Use Debian stable netinst, no desktop environment, standard utilities, and SSH if desired. Keep the system headless. This is the best balance of a small base, predictable systemd services, package availability, and portability across amd64 and AArch64.

### Raspberry Pi: Raspberry Pi OS Lite 64-bit

Use this for the first Pi deployment if it saves time on board-specific boot and hardware support. The same application services should run on Debian ARM64 where possible. Do not build the whole MVP around Pi-only assumptions.

### Why not the alternatives right now?

- **Arch Linux:** excellent for learning and current packages, but rolling updates introduce unnecessary variables during the first architecture proof.
- **Alpine:** very small, but musl and its service/runtime conventions can add friction for software and dependencies that assume glibc/systemd. Revisit if image size becomes a real constraint.
- **NixOS:** excellent for declarative/reproducible system configuration, but introduces a different operational model. It may be a strong later deployment option, not the simplest first integration host.
- **Ubuntu Server:** also a valid host, especially if your target hardware or dependencies are better supported there. Debian is the simpler neutral baseline for this project.
- **LFS:** valuable for understanding and eventually controlling the base system, but too much work before the services and contracts are proven.

## 16. MVP acceptance checklist

- [ ] Clean Debian minimal install boots to console.
- [ ] Coordinator runs as a systemd service.
- [ ] `osctl status` reports service and database health.
- [ ] Tasks and agents can be registered and queried.
- [ ] Santaro can run a task in a dedicated workspace.
- [ ] Keegan can return project context.
- [ ] Two agents can run concurrently in separate workspaces.
- [ ] Read/write claims and lease expiry work.
- [ ] Overlapping changes create a preserved conflict, not a crash.
- [ ] Independent patches can be integrated.
- [ ] Coordinator restart recovers task/claim/integration state safely.
- [ ] Events can drive a live CLI or minimal web view.
- [ ] All write and execution actions are audited.

## 17. Official references

- Debian releases and lifecycle: https://www.debian.org/releases/
- Debian 13 release information: https://www.debian.org/releases/stable/
- Debian 13.8 announcement: https://www.debian.org/News/2026/20261121
- Linux From Scratch stable systemd book: https://www.linuxfromscratch.org/lfs/view/stable-systemd/
- Raspberry Pi OS: https://www.raspberrypi.com/software/

The distro is a means to an end. Keep the host boring so the novel parts of the project can be tested quickly.
