# 2. Intermediate System: LFS with a Graph Filesystem Layer

**Status:** Learning and systems-integration stage  
**Purpose:** Build a small, understandable Linux system from source, then add the first OS-level services and a graph layer over a conventional filesystem.

---

## 1. Objective

This stage bridges the practical Linux-host MVP and the eventual custom distribution.

The goal is to understand how a Linux system is assembled and how its services fit together, while producing a bootable environment that runs the project's core services. The graph filesystem at this stage is **not a new kernel filesystem**. It is a graph service layered over an ordinary filesystem, exposed through a native API and optional CLI.

Use Linux From Scratch (LFS) to learn the toolchain, C library, kernel, boot process, init system, and base userspace. Use Beyond Linux From Scratch (BLFS) selectively for packages needed beyond the core LFS book.

The current stable LFS systemd book is version 13.1. Read its errata and security advisories alongside the book. Do not use the continuously changing development book as the basis for a reproducible build.

## 2. Scope and non-goals

### In scope

- Build an LFS system in a virtual machine first.
- Use the systemd edition.
- Boot to a text console with SSH and networking.
- Add the project's Rust services and required runtimes.
- Implement a graph index over ext4 or another standard Linux filesystem.
- Expose graph and filesystem operations through a local Unix socket API.
- Track files, directories, projects, repositories, and eventually symbols.
- Add event monitoring, reconciliation, hashes, and version metadata.
- Package the system reproducibly and document the build.

### Explicitly out of scope

- Writing a custom kernel.
- Replacing the Linux VFS.
- Designing a new disk format.
- Making every file operation graph-native inside the kernel.
- Implementing a distributed filesystem.
- Implementing a new VPN.
- Running a full graphical desktop.
- Making a local model responsible for filesystem permissions.

## 3. Recommended build environment

### Start in a VM

Build LFS in a VM on the main development machine. Use snapshots before major stages. Keep a separate source/build volume and record exact versions and checksums.

Reasons:

- A failed build should not break the daily-use host.
- Snapshots make it easy to return to a known state.
- The build can be repeated and documented.
- Kernel and bootloader experiments are safer.
- You can later export the image or reproduce it on physical hardware.

Build x86_64 first. Once the design is stable, investigate an ARM64 build for the Raspberry Pi. Do not assume the exact same bootloader and firmware path works on both architectures.

### LFS sequence

1. Verify host prerequisites exactly as the LFS book specifies.
2. Create a dedicated LFS build user and filesystem.
3. Build the temporary toolchain.
4. Enter the chroot and build the base system.
5. Configure systemd, networking, users, locale, and console.
6. Build and install the kernel and bootloader for the VM.
7. Boot and validate the base system.
8. Add only the packages needed for the OS services.

Follow the current stable LFS book rather than copying an old tutorial. LFS is a learning and integration exercise; it is not automatically the best way to produce the first usable MVP.

## 4. Minimal system profile

Target a headless, terminal-first machine.

| Component              | Initial choice                                                |
| ---------------------- | ------------------------------------------------------------- |
| Kernel                 | Linux kernel built/configured for target VM                   |
| Init/service manager   | systemd                                                       |
| Filesystem             | ext4 initially                                                |
| Networking             | systemd-networkd or another minimal, documented configuration |
| Remote access          | OpenSSH                                                       |
| Shell                  | Bash or another standard shell                                |
| Core utilities         | LFS base system                                               |
| Service implementation | Rust                                                          |
| Metadata store         | SQLite                                                        |
| Local IPC              | Unix domain socket                                            |
| API encoding           | Versioned JSON initially                                      |
| UI                     | TTY/SSH CLI; no desktop environment                           |
| Build/test             | Git, compiler/toolchain, test utilities as needed             |

A minimal text-console system is sufficient. Add a lightweight graphical environment only if a concrete interaction requirement cannot be met through the terminal or phone PWA.

## 5. Graph filesystem layer: design

### The key distinction

The underlying filesystem continues to store files and directories. The graph service maintains a semantic representation of those resources and their relationships.

For example, a source file remains an ordinary file at `/home/user/project/src/main.rs`. The graph adds:

- A stable resource ID.
- A relationship to its parent directory.
- A relationship to its project/repository.
- A relationship to symbols defined in the file.
- A content hash and observed version.
- Relationships to dependencies, tasks, agents, and workspaces.

This gives agents graph navigation without requiring a custom filesystem driver.

### Initial graph schema

Suggested entities:

```text
Resource
  id
  kind
  canonical_uri
  filesystem_device
  inode (where useful)
  content_hash
  version
  created_at
  updated_at
  last_indexed_at

Edge
  source_id
  relation
  target_id
  provenance
  confidence
  updated_at

Project
  id
  root_resource_id
  name
  repository_metadata

Symbol
  id
  file_resource_id
  language
  kind
  name
  qualified_name
  source_range
  content_hash
```

Use stable IDs that do not rely solely on a path. Paths can change; inodes can be reused; hashes can change when content changes. Store enough metadata to reconcile identity and changes rather than treating any single identifier as permanent.

### Initial relationships

- Directory `contains` file/directory.
- File `belongs_to` project.
- File `imports` module.
- File `defines` symbol.
- Symbol `calls` symbol, where language analysis supports it.
- Project `depends_on` project/package.
- Resource `derived_from` resource.
- Agent `working_in` workspace.
- Agent `claims` resource.

### Storage

Use SQLite initially:

- Tables for resources, edges, projects, symbols, versions, and indexing state.
- Foreign keys and indexes for common traversal patterns.
- FTS5 for full-text search.
- Transactions for consistent graph updates.
- A schema version and migration mechanism from the beginning.

Keep file contents outside SQLite. The graph database is metadata and relationships, not a second copy of the filesystem.

## 6. Filesystem observation and reconciliation

A watcher is useful, but filesystem events can be lost or coalesced and do not replace reconciliation.

Implement two mechanisms:

1. **Event-driven updates:** watch project roots and enqueue create, modify, move, and delete events. Start with inotify.
2. **Periodic reconciliation:** walk indexed roots, compare metadata and hashes, repair missing nodes/edges, and detect changes made while the service was stopped.

Do not perform expensive parsing or hashing directly inside the event callback. The callback should enqueue work. A worker pool performs stat/hash/parse operations and commits graph updates transactionally.

Potential later mechanisms:

- fanotify for more advanced monitoring or access mediation.
- Tree-sitter for language-aware symbol extraction.
- Git metadata for repository and commit context.
- Content hashing for version checks and stale-write detection.

Never claim that an inotify watcher alone guarantees complete synchronization.

## 7. Graph API and CLI

Expose graph operations through the same native API direction as the full system.

Initial operations:

```text
fs.list(path_or_resource_id)
fs.stat(path_or_resource_id)
fs.read(resource_id, expected_version?)
fs.search(query, project_id?)
graph.neighbors(resource_id, relation?)
graph.path(source_id, target_id)
graph.query(expression_or_filter)
project.context(project_id)
index.status(project_id)
index.reconcile(project_id)
```

CLI examples:

```bash
osctl status
osctl graph search "authentication handler"
osctl graph neighbors <resource-id>
osctl project context <project>
osctl index reconcile <project>
osctl fs stat <path>
```

The CLI is a thin client. It should not independently implement graph semantics or bypass service permissions.

## 8. Agent-aware graph and concurrency

The intermediate system should include the first practical version of Swarm/GraphLock.

### First version

- Register each agent with a unique ID, parent ID, task ID, and workspace.
- Track its current resource and intended targets.
- Support compatible read claims and exclusive write reservations.
- Give reservations a lease expiry and heartbeat.
- Store the resource version/hash observed when the claim was made.
- Reject stale write proposals or send them through rebase/retry.
- Log claim, renew, release, expiry, and conflict events.

### Workspaces

For Git repositories, use Git worktrees as the initial implementation. Keep a generic workspace interface so non-Git projects can later use copied, reflinked, or snapshot-based workspaces.

Each agent works in its own workspace. The coordinator records the base commit/hash and changed-resource set. Changes are submitted as patches for validation and integration. A conflict becomes a queued state, not an agent crash.

### Live visualization

The intermediate build can start with a simple terminal or web view:

- Active agents and parent/child delegation.
- Current workspace and target resources.
- Read/write claims and lease expiration.
- Files changed by each agent.
- Conflicting resources.
- Proposed diff and integration status.

Do not build a sophisticated animated graph before the registry, reservations, and event stream are trustworthy.

## 9. Service decomposition

Keep the OS service small and split into modules before splitting into many daemons.

```text
os-core/
  api/
  identity/
  policy/
  graph/
  filesystem/
  versions/
  workspaces/
  coordination/
    agent_registry/
    reservations/
    leases/
    conflicts/
    integration/
  events/
  cli/
```

Potential separate processes later:

- `os-coordinator`: task and agent coordination.
- `os-graphd`: graph indexing and query service.
- `os-noded`: machine identity and distributed-node service.
- `osctl`: command-line client.

Start with one daemon if that makes transactions and deployment simpler. Split processes only when isolation, lifecycle, scaling, or security boundaries justify it.

## 10. Security model

Even in the intermediate system:

- Use Unix socket permissions and authenticated local principals.
- Do not expose unrestricted write operations to every agent.
- Separate read and write capabilities.
- Restrict each agent to its workspace.
- Log all mutations and process launches.
- Keep secrets out of graph indexing and model context.
- Treat model-generated commands as untrusted input.
- Require deterministic policy checks before execution.

Do not rely on advisory locks alone if agents can write directly to the underlying shared filesystem. Workspace isolation is the primary first defense. Stronger mediation can be introduced later.

## 11. Testing and acceptance criteria

The intermediate system is ready when:

- The LFS VM boots reliably to a console.
- Networking and SSH work after reboot.
- Core services start and recover under systemd.
- The graph index can scan a project and answer basic queries.
- External file changes are reflected after event processing or reconciliation.
- A restart does not destroy graph consistency.
- Two agents can read the same file concurrently.
- Two agents attempting overlapping writes are isolated and produce an integration conflict rather than corrupting the same working tree.
- Expired leases are recovered.
- A stale patch is detected.
- All significant operations appear in an event/audit log.
- The system can be rebuilt from documented steps.

## 12. What comes after this stage

Once the LFS system works, compare it against the Debian host MVP:

- Which services are truly OS-level?
- Which packages are needed in the base image?
- Which parts should remain optional applications?
- What is difficult to maintain in LFS?
- Can the build be reproduced on x86_64 and ARM64?
- Is there a real reason to replace the base distribution?

The likely next step is a reproducible custom image, not a custom kernel or filesystem. Keep the graph overlay and API stable while changing the underlying distribution.

## 13. References

- Linux From Scratch stable book: https://www.linuxfromscratch.org/lfs/view/stable-systemd/
- LFS downloads, errata, and security advisories: https://www.linuxfromscratch.org/lfs/download.html
- Beyond Linux From Scratch: https://www.linuxfromscratch.org/blfs/view/stable-systemd/

Use the stable systemd book and check errata/security advisories before each build.
