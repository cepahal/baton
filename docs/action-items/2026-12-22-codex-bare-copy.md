# Baton and Santaro must launch a complete Codex CLI

**Date:** 2026-12-22. **Severity:** blocks every Codex orchestrator session started
from a cold `baton start`.

## What happened

A Codex orchestrator session answered that it could not start: every tool call
failed with

```
failed to spawn code-mode host %USERPROFILE%\.codex\.sandbox-bin\codex-code-mode-host.exe:
host executable was not found
```

No files changed and no workers ran. Codex still exited 0, so Baton recorded the
turn as a normal reply.

## Cause

`%USERPROFILE%\.codex\.sandbox-bin` holds `codex.exe` alone. Codex on Windows
starts `codex-code-mode-host.exe` and `codex-command-runner.exe` from its own
folder, so that copy launches but cannot run a tool.

Baton and Santaro each find CLIs on their own, and they disagreed:

|                                         | Santaro (workers)                                                | Baton (orchestrator)     |
| --------------------------------------- | ---------------------------------------------------------------- | ------------------------ |
| Rejects `codex.exe` without its helpers | yes, since 2026-12-20                                            | **no**                   |
| Looks in the Codex Store app            | by listing `Program Files\WindowsApps`, which **Windows denies** | **no**                   |
| Ended up with                           | `.plugin-appserver` copy, 0.166.0-alpha.6                        | `.sandbox-bin` bare copy |

The complete, current CLI (0.179.0) is in the Store package's `app\resources`.
A cold start has no `codex` on `PATH`, so both fell through to the fallback
folders. A Baton started from inside Codex inherits a `PATH` that has the Store
folder, which is why this did not show up every time.

## Action

1. **Baton:** skip a `codex.exe` that lacks its helpers, find the Store app's
   `app\resources`, and when only a bare copy exists say which file is missing.
   (`packages/daemon/src/agent-locate.ts`)
2. **Santaro:** find the Store package through the per-user package registry
   instead of listing `WindowsApps`. (`src/locate.rs`)
3. **Survive Codex updates:** look in the desktop app's per-version folders
   (`%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>`) and the standalone installer's,
   accept the standalone layout (the command runner is in `codex-resources`),
   use a release that ships only one helper when no complete one exists, and have
   a running Santaro look Codex up again at each launch instead of once at start.
4. **Ship:** rebuild the Santaro router and the Baton desktop app; the installed
   copies keep the old behaviour until then. Claude Desktop runs
   `target\release\santaro-router.exe` directly and locks it, so quit it first.

## Done when

- With the `PATH` of a cold start, Baton and Santaro both resolve a `codex.exe`
  that has both helpers beside it, and `codex exec` can run a command with it.
- `pnpm check` and Santaro's `cargo test` pass, with a test for each defect.

## Not covered

- A portable Codex that is not on `PATH`, not a Store package, not in a known
  folder and not named by `BATON_CODEX_BINARY` (or Santaro's
  `[backends.codex].binary`) is not discovered; neither tool scans the disk.
- Baton still trusts exit code 0, so a session whose tools all fail is recorded
  as a reply.
