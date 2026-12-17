# 1. Full Vision: A Distributed, Agent-Native Linux Operating System

**Status:** End-state architecture and product vision  
**Working project components:** Baton, Santaro, Keegan  
**Core idea:** Build an operating environment in which humans and AI agents interact with the computer through a structured, semantic, permission-aware system interface, rather than relying primarily on screenshots, mouse automation, and unstructured shell access.

---

## 1. Executive vision

The goal is not to put a chatbot on top of Linux. The goal is to make the operating system itself understandable, navigable, and safely operable by AI agents.

A user should be able to ask an agent to investigate a project, change code, launch a process, use another computer's compute resources, or coordinate a group of agents. The agent should interact with a compact native command API that exposes files, projects, processes, machines, capabilities, and tasks as structured resources.

The OS should provide:

- **A semantic, graph-oriented view of the system.** Files, directories, projects, symbols, processes, agents, machines, devices, and compute resources are represented as related objects.
- **A native agent interface.** Agents use structured commands and event streams rather than depending on visual UI automation.
- **A local intelligence layer.** A small local model can translate natural language into candidate commands, navigate the system graph, and help route requests. Deterministic services validate and execute those commands.
- **Multi-agent coordination.** Agents can work concurrently without silently overwriting one another, deadlocking, or crashing when they touch the same resource.
- **A security and policy layer.** Users and organizations define what agents may read, write, execute, install, share, or delegate. Policies are enforced by deterministic software, not by trusting a model.
- **A distributed machine fabric.** Computers can pair securely and contribute compute, storage, and task execution to a private network.
- **Multiple interaction surfaces.** A terminal-first native interface, a lightweight desktop experience, and a phone interface for dispatching and monitoring work.
- **A reproducible Linux distribution.** The same core services can run on a Raspberry Pi coordinator, laptops, desktops, and dedicated worker machines.

The system should remain useful without a local LLM, without a graphical desktop, and without an internet connection for local operations.

## 2. Product principles

1. **Linux, not a home-grown kernel.** Use the Linux kernel and standard userspace foundations. Concentrate innovation in system services, APIs, graph semantics, coordination, and distribution integration.
2. **Structured interfaces first.** A model should be able to list, query, read, write, link, execute, and observe resources through typed operations.
3. **Models propose; services decide.** Models can interpret intent and suggest actions. Permission checks, reservations, validation, and execution are deterministic.
4. **Normal files remain normal files initially.** A graph layer should index and relate ordinary files before any attempt to create a new filesystem.
5. **Isolation before collaboration.** Agents should work in isolated workspaces and submit changes for integration, not concurrently mutate one shared working directory.
6. **Composable services.** Baton, Santaro, Keegan, and future services should communicate through versioned contracts, events, and capability discovery.
7. **Local-first, distributed when useful.** A machine should work independently and join a private network when other nodes are available.
8. **Observable by design.** Every task, delegation, claim, write, process, and policy decision should be inspectable.
9. **Incremental implementation.** Prove each layer on ordinary Linux before making it part of a custom image.

## 3. High-level architecture

```text
Human interfaces                 External agents / models
Terminal CLI                     MCP / agent adapters
Phone PWA                        API clients
Desktop shell                    Remote task clients
       \                              /
        +------ Native command API --+
                       |
             Identity and policy
                       |
       +---------------+----------------+
       |               |                |
  Agent runtime     Graph services   Event system
  and delegation    and indexing     and audit log
       |               |                |
       +---------------+----------------+
                       |
             Coordination / Swarm
       reservations, leases, workspaces,
       conflicts, integration, scheduling
                       |
       +---------------+----------------+
       |               |                |
   Process API      Filesystem API   Distributed node API
       |               |                |
       +---------------+----------------+
                       |
                Linux userspace
                       |
                 Linux kernel
                       |
        Local hardware / networked nodes
```

### Layer responsibilities

| Layer               | Responsibility                                                               |
| ------------------- | ---------------------------------------------------------------------------- |
| Interaction         | CLI, phone PWA, desktop shell, external agent interfaces                     |
| Native command API  | Versioned, typed operations and event subscriptions                          |
| Identity and policy | Users, agents, capabilities, scopes, approval rules, audit                   |
| Agent runtime       | Task lifecycle, delegation, model routing, handoffs                          |
| Graph services      | Filesystem graph, project graph, process/device/node relationships           |
| Coordination        | Reservations, leases, isolated workspaces, conflict detection, integration   |
| Native OS services  | Filesystem access, process lifecycle, events, networking, resource discovery |
| Linux foundation    | Kernel, systemd, drivers, standard filesystems, networking                   |

## 4. The three existing projects

Keep the projects distinct. Integrate them through shared contracts instead of prematurely merging or rewriting them.

### Baton: coordination and human-facing workflow

Baton should own the user-facing workflow and the state of multi-step work:

- Task creation, status, cancellation, and history.
- Delegation trees and parent/child relationships.
- Human approvals and handoffs.
- Session and workflow state.
- Live activity stream and visualization.
- Phone-first PWA and desktop/terminal integrations.
- Visibility into agent progress, resource claims, and proposed changes.

Baton is not the kernel, filesystem, or sole source of truth for file ownership. It consumes the coordinator's authoritative state.

### Santaro: model routing and execution

Santaro should own model and agent execution:

- Route tasks to Codex, Antigravity, Claude Code, local models, or future backends.
- Normalize provider-specific execution behind a stable interface.
- Start, monitor, cancel, and collect results from delegated agents.
- Pass task context, capabilities, workspace identity, and constraints.
- Report events to the coordinator.
- Support a hierarchy such as a top-level model delegating to coding agents, which delegate to additional agents.

Every child agent needs its own identity and workspace. A parent can observe and manage its children but should not implicitly inherit ownership of all their resources.

### Keegan: knowledge and semantic context

Keegan should own project/code knowledge and semantic retrieval:

- Build and maintain project and code graphs.
- Index symbols, dependencies, documentation, and relevant notes.
- Provide agents with compact context rather than requiring them to read every file.
- Expose graph queries through an API/MCP interface.
- Maintain persistent project knowledge.

Keegan's project/code graph and the OS-wide resource graph are related but not identical. They can share identifiers, graph infrastructure, and event sources while retaining separate schemas and responsibilities.

## 5. Graph-oriented filesystem and system model

The first graph implementation should be a **semantic graph overlay** on an ordinary filesystem. The long-term interface may feel like a graph-native filesystem, but the initial implementation should not replace ext4, Btrfs, or the Linux VFS.

### Graph objects

- `File`, `Directory`, `Symlink`
- `Project`, `Repository`, `Package`
- `Symbol`, `Function`, `Class`, `Module`
- `Process`, `Service`, `Socket`
- `Agent`, `Task`, `Workspace`
- `Machine`, `Device`, `Volume`
- `Capability`, `Policy`, `Reservation`
- `Artifact`, `Build`, `TestRun`

### Relationships

Examples:

- `contains`: directory → file
- `belongs_to`: file → project
- `imports`: source file → module
- `defines`: source file → symbol
- `depends_on`: package → package
- `runs_as`: process → user/service
- `spawned_by`: process → agent/task
- `working_in`: agent → workspace
- `claims`: agent → resource
- `hosted_on`: process → machine
- `available_on`: capability → machine
- `produced`: task → artifact

Every object should have a stable ID, canonical path or locator where relevant, metadata, version/hash, timestamps, and provenance. The graph should support incremental updates and reconciliation against the actual filesystem.

### Storage strategy

Start with SQLite for metadata and graph relationships, with FTS5 for text search. Keep file contents in the normal filesystem. Add a dedicated graph database only if measured scale or query complexity justifies it.

Use filesystem event notifications for fast updates, but do not trust events as the only source of truth. Add periodic reconciliation and content hashing so missed events, external edits, and restarts do not corrupt the index.

Potential Linux mechanisms include inotify for ordinary change observation and fanotify where stronger filesystem monitoring or access mediation is required. The exact mechanism should be chosen based on kernel support and the enforcement guarantees actually needed.

## 6. Native command API

Expose a small, composable, versioned command protocol. Use a Unix domain socket for local communication initially, with JSON or another clearly versioned structured encoding. Add remote transport after local semantics are stable.

Illustrative command families:

```text
fs.list
fs.stat
fs.read
fs.write
fs.search
fs.query
fs.link
fs.diff
project.context
graph.neighbors
graph.path
proc.list
proc.spawn
proc.status
proc.signal
agent.submit
agent.status
agent.cancel
agent.delegate
workspace.create
workspace.diff
workspace.integrate
claim.acquire
claim.renew
claim.release
node.list
node.pair
node.resources
compute.submit
event.subscribe
policy.check
```

Each request should carry:

- Protocol version.
- Request ID and idempotency key where appropriate.
- Authenticated principal/agent identity.
- Capability or authorization context.
- Target resource IDs, not only raw paths.
- Expected resource version/hash for writes.
- Deadline/cancellation context where relevant.

Each response should return structured success or error data, resource versions, and trace/task IDs. Long-running operations should return a task handle and publish events rather than holding a request open indefinitely.

Batching is important. Agents should be able to request a compact project context or execute a validated sequence of related read operations without making dozens of round trips.

## 7. Multi-agent concurrency: Swarm / GraphLock

The multi-agent collision problem is a core OS problem, not merely a visualization problem.

When a hierarchy of models delegates work to many agents, two agents may edit the same file, symbol, configuration, or generated artifact. The system must prevent silent corruption and allow agents to continue productively when a conflict occurs.

### Agent activity registry

Track for every agent:

- Agent ID and parent/delegator ID.
- Task ID and current status.
- Machine and workspace.
- Current graph node or resource.
- Intended target resources.
- Access mode: read, write, execute, or administrative.
- Current reservations and lease expiry.
- Last heartbeat and recent events.

### Claims, reservations, and leases

Distinguish a **soft intent** from a **hard reservation**.

- Soft intent: an agent expects to work on a resource. It helps routing and conflict prediction but does not block other agents.
- Read claim: multiple agents may hold compatible read claims.
- Exclusive write reservation: one workspace/agent is designated to submit a change against a resource version.
- Execute claim: controls potentially conflicting operations such as builds, tests, deployment, or device access.

Reservations should be time-limited leases with renewal, heartbeat, expiry, and recovery. A crashed agent must not permanently lock a file.

Use resource granularity progressively: project → directory → file → symbol/function → content region. Start with file-level claims. Only add finer granularity when real workloads demonstrate the need.

### Isolated workspaces and integration

Never let multiple agents directly mutate the same physical working directory.

1. Create an isolated workspace for each task/agent. Git worktrees are a practical first implementation for Git repositories, but the workspace abstraction should not depend on Git.
2. Record the base commit and file/content hashes.
3. Give each agent its own working tree and declared scope.
4. Capture its patch and changed-resource set.
5. Validate tests, policy, and expected base versions.
6. Integrate independent changes automatically when safe.
7. Queue overlapping changes for conflict resolution.
8. Preserve both proposals and the conflict context. A merge conflict should be a normal state, not a crashed agent.
9. Release claims and clean up workspaces when work completes or expires.

An agent whose patch is waiting for integration should be able to continue on unrelated work.

### Stale reads and deadlocks

- Every write proposal should state the base version/hash it read.
- Reject or flag stale writes and request rebase/retry.
- Define consistent reservation ordering for multi-resource tasks.
- Detect wait cycles and avoid indefinite waits.
- Expire leases and recover abandoned work.
- Keep an auditable history of claim, renewal, release, rejection, and integration events.

### Live graph visualization

The “spiders moving through the graph” concept is a useful visualization of actual coordination state.

Show:

- Graph nodes for files, projects, processes, machines, and other resources.
- Agent “spiders” with identity, task, parent, and current workspace.
- Read activity and write reservations using distinct visual states.
- Soft intent versus hard ownership.
- Conflicts and dependency edges.
- Recent traversal trails and event history.
- Proposed diffs beside current resource versions.
- Integration queue and resolution status.

The visualization is a view over the authoritative registry and event stream. It must not become a second, disconnected locking system. A live diff and overlap inspector will be more operationally useful than animation alone.

### Predictive routing

Before delegating, the coordinator can inspect the graph and active claims to identify independent work. Santaro can decompose a task into subtasks, while the coordinator recommends files/resources that are unlikely to overlap. This is advisory; reservations and isolated workspaces remain the enforcement mechanism.

## 8. Security and organizational policy

The system grants agents meaningful computer access, so security must be a first-class native service.

### Deterministic enforcement

Policies should be evaluated by ordinary code using:

- Principal identity: human, service, agent, child agent.
- Capability: read, write, execute, network, install, pair, deploy, administer.
- Scope: resource, project, directory, machine, network, time window.
- Context: task, parent delegation, workspace, risk class.
- Conditions: approval required, read-only, sandboxed, denied.

Possible outcomes: allow, deny, require approval, allow in sandbox, or allow with audit.

A local model may summarize intent or flag unusual behavior, but it must never be the final authority for access control. A model-generated “safe” assessment cannot override a deterministic deny.

### Isolation and least privilege

- Run agents under separate OS identities or in appropriately isolated sandboxes.
- Give each agent only the capabilities and workspace scope it needs.
- Prevent agents from bypassing coordinator-managed writes where enforcement is required.
- Keep secrets outside ordinary project context and prevent accidental indexing.
- Audit command execution, file writes, network access, privilege changes, and delegation.
- Provide emergency stop/revoke for an agent, task, or machine.

## 9. Distributed machine fabric

Machines should pair into a private network and expose their capabilities to the coordinator.

### Node roles

- **Coordinator:** task routing, identity, event aggregation, scheduling.
- **Worker:** executes agent tasks, builds, tests, model inference, or other jobs.
- **Storage node:** hosts replicated or shared artifacts and indexed data.
- A machine may have multiple roles, and roles should be configurable.

### Pairing and connectivity

- Use WireGuard-based connectivity through Tailscale or Headscale initially. Do not invent a VPN protocol.
- Use cryptographic machine identities and explicit pairing approval.
- Discover local nodes with mDNS where useful, then establish authenticated private connectivity.
- Support revocation, rotation, and machine trust levels.

### Scheduling

Discover CPU, RAM, accelerators, storage, OS/architecture, installed runtimes, and current load. Schedule independent jobs to suitable nodes. Start with remote job execution and artifact transfer; do not attempt distributed RAM or transparent distributed processes in the MVP.

A Raspberry Pi can act as an always-on coordinator for lightweight services, control, and monitoring. Heavy builds, model inference, and training should be sent to more capable workers.

## 10. Local intelligence

Train or fine-tune a small local model specifically for system navigation and command translation.

Its job is not to replace a general-purpose coding model. It should:

- Map natural-language requests to candidate API operations.
- Resolve references using graph context.
- Ask for clarification when targets or actions are ambiguous.
- Produce structured command plans.
- Explain expected effects and permissions.
- Help route tasks to the correct service or machine.

A deterministic planner/validator checks schema, scope, versions, and permissions before execution. The local model can be optional and replaceable.

### Training and evaluation

Use the Duke Compute Cluster or other approved compute for controlled experiments, following the cluster's current policies and scheduling requirements. Build a dataset of natural-language intents paired with valid API plans, including ambiguous, denied, stale-version, and adversarial cases. Evaluate exact command correctness, argument accuracy, refusal/clarification behavior, and policy compliance. Keep training, evaluation, and production execution separate.

## 11. Phone and desktop experience

Build a mobile-first PWA that extends Baton rather than creating an unrelated second dashboard.

Phone capabilities:

- Submit and dispatch tasks.
- View delegation trees and agent status.
- Inspect logs, diffs, approvals, and conflicts.
- Pause, cancel, or revoke work.
- Pair or inspect machines.
- Receive completion/failure notifications.
- Resume a session from another device.

Desktop experience should remain minimal. A terminal-first environment with a small optional status/control surface is enough initially. The OS should not require a heavyweight desktop environment to function.

## 12. Distribution and hardware strategy

Maintain separate builds for x86_64 and ARM64. Keep application services portable and package them separately from the base OS.

- Raspberry Pi: coordinator, lightweight worker, network gateway, or always-on controller.
- Laptop/workstation: interactive host and high-capability worker.
- Dedicated server: coordinator, storage, or compute worker.
- DCC/remote cluster: approved batch workloads and experiments, not an assumed always-on OS node.

Use standard Linux filesystems at first. A graph overlay is a service and API, not a new on-disk filesystem format. Build a custom distribution only after the host integration layer is stable and its required base packages are known.

## 13. Suggested implementation milestones

### Milestone 1: Linux host MVP

- Minimal Debian host.
- One local coordinator daemon and versioned command API.
- Santaro execution adapter.
- Keegan graph/index adapter.
- Isolated per-agent workspaces.
- File-level reservations and leases.
- Event stream and audit log.
- CLI for status, tasks, claims, diffs, and basic graph queries.

### Milestone 2: Graph layer

- Stable graph IDs and SQLite schema.
- Filesystem watcher plus reconciliation.
- Project/file/symbol relationships.
- Search, neighbors, path, and context queries.
- Version/hash-aware reads and writes.

### Milestone 3: Swarm coordination

- Agent registry and delegation tree.
- Claims, leases, heartbeat, expiry, and crash recovery.
- Workspace diff and integration queue.
- Conflict inspection and safe auto-integration.
- Live graph visualization.

### Milestone 4: Distributed nodes

- Secure pairing and private connectivity.
- Node registry and resource discovery.
- Remote job execution and artifact transfer.
- Basic scheduling and role configuration.

### Milestone 5: Local intelligence and policy

- Capability and scope policy engine.
- Sandboxing and approvals.
- Local command-navigation model.
- Evaluation dataset and safety tests.

### Milestone 6: Phone experience and custom image

- Baton PWA integration.
- Notifications, approvals, task monitoring.
- Reproducible x86_64 and ARM64 images.
- Optional minimal desktop/status UI.

### Milestone 7: Long-term system evolution

- Finer-grained symbol/resource coordination.
- More sophisticated graph queries and semantic retrieval.
- Policy-aware predictive scheduling.
- Stronger filesystem mediation where justified.
- Consider a true graph-native filesystem only if the overlay demonstrably becomes a bottleneck.

## 14. What success looks like

A user can ask an agent to implement a feature. The system identifies the project and relevant graph context, creates an isolated workspace, delegates subtasks to several agents, reserves shared resources safely, and streams activity to the user. Agents can work in parallel. Conflicting patches are detected and queued rather than causing crashes or silent overwrites. A policy engine controls what each agent can do. The task can use another paired machine for builds or compute. The user can monitor and approve the work from a phone, terminal, or desktop.

The result is an AI-native distributed computing environment built on Linux, not a collection of disconnected AI tools.

**Author:** Grant Andrews, 12/15/2026 (and Codex)
