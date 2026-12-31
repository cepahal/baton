# baton

Baton streams your team's live Claude Code, Codex and Cursor sessions to a
shared canvas: see what everyone's agents are doing, leave sticky notes, hand
work between sessions, and lend each other's machines for agent work.
**Nothing is shared until you say so**: see [what Baton shares](docs/what-baton-shares.md).

## Set up with an agent

Paste this into Claude Code, Codex or Cursor on each machine (macOS, Windows or Linux):

```text
Install Baton on this machine. Clone https://github.com/cepahal/baton.git into
~/baton (or $HOME\baton on Windows) and follow docs/setup-teammate.md step by
step; if I say this machine is the team server, follow docs/setup-server.md
instead. Ask me before anything that needs admin rights, a password, or my
team token, and stop with the exact error if a step fails. At the end, start
Baton and give me the viewer URL.
```

## Tailscale in two minutes

Baton's machines talk over [Tailscale](https://tailscale.com), a private
encrypted network, so nothing is exposed to the internet.

1. Install it: macOS `brew install --cask tailscale` (or the App Store),
   Windows/Linux from <https://tailscale.com/download>.
2. Sign in on every machine with the **same** account or the team's tailnet.
3. Check: `tailscale status` lists your other machines. Use a machine's name
   from that list (or `tailscale ip -4`) wherever Baton asks for the server.

## Using it

- **Your own viewer:** `baton start`, then open <http://127.0.0.1:7777/>.
- **Team canvas:** one person runs `baton serve`; everyone else runs
  `baton share` in each repo to share, then `baton start --server ws://<server>:7777`.
- **Network (shared compute):** open the **Network** tab, switch it on, pair
  machines by matching a six-digit code, and pick one machine as the admin that
  holds the files. Orchestrators can then send tasks to agents and local models
  on paired machines; results come back as `baton/remote-<task>` branches.
  Details: [docs/shared-compute-mvp.md](docs/shared-compute-mvp.md).
- **Handoffs:** drag one session onto another. See [docs/handoff.md](docs/handoff.md).
- `baton --help` lists every command; `baton doctor` checks the setup;
  `baton report` collects redacted logs for a bug report.

Update with `git pull && pnpm install && pnpm build` in the checkout, server
first. State lives in `~/.local/state/baton/` (macOS/Linux) or
`%LOCALAPPDATA%\baton\` (Windows).

## Related

- [Santaro](https://github.com/cepahal/santaro) routes tasks across agents and
  local models; [Keegan](https://github.com/cepahal/keegan) gives agents your
  notes and code graphs. Separate downloads; Baton finds them through the
  [agentlink registry](docs/agentlink.md).
- Inside Claude Desktop: [docs/claude-desktop.md](docs/claude-desktop.md).
- Developers: [CLAUDE.md](CLAUDE.md), `pnpm check` before any change.
- Windows releases: set the new version in `packages/core/src/version.ts`,
  `docs/version.md` and each `package.json`, push a matching `v` tag, then
  publish the draft release that the tag builds.
