# Baton Desktop

Baton ships desktop wrappers for Windows x64 (WebView2) and macOS (AppKit + WKWebView) that bundle Node and keep the local service available to the desktop window and MCP sidebar. Santaro and Keegan are separate downloads: install them to enable delegation and project search, and Baton finds them through the [agentlink registry](../docs/agentlink.md).

## Ordered project tasks

Open Settings → Delegation order. Add, remove or swap workers. A local model cannot lead a delegation order: to use only the local model, turn Delegation off and choose it. For a remote worker, select its model in the agent picker first. Project tasks support Claude Code, Codex, Antigravity and Ollama. Only include remote workers when the project may be sent to them.

In a new conversation, open **+**, turn on **Delegation**, then choose **Select project folder**. The last folder you added becomes the project. Expand **Project options** to limit edits or set a check. Describe the task and optionally supply comma-separated editable paths, read-only inputs and a trusted Python test filename in the project root. Baton asks Santaro to run each worker at most once and stops on success. Workers use the same directory, so later attempts can see partial edits. Without a test, completion checks for changed content only. Delegation starts off. With it off, the selected orchestrator handles the request directly and folders are attached as context. Follow-ups keep the conversation mode.

The Windows portable build uses port 7797 and a separate profile under %LOCALAPPDATA%\Baton\Portable. Keep the extracted folder together. The included Santaro reads its usual configuration or uses embedded defaults. To package a portable build from source pass -SantaroRelease with the path to the Santaro release directory to desktop/build.ps1.

## Windows x64

Extract the entire ZIP and open **Baton.exe**. Baton uses the Windows WebView2 runtime. While the local service starts, the opening animation plays and holds on the Baton logo until it is ready.

Open **My Sessions** and select a saved conversation to continue it. The local service stores orchestrator prompts, replies, settings and pending questions under `%LOCALAPPDATA%\baton`. An interrupted turn can be continued from its card. Workers use their existing Santaro database.

## macOS

Build an unsigned **Baton.app** on macOS (requires Node, pnpm, and Xcode Command Line Tools):

```sh
./desktop/mac/build.sh
```

This packages `dist/Baton.app` with the bundled Node runtime, daemon, and web viewer. It does not run `codesign` or notarization automatically. To sign and notarize for distribution with a Developer ID certificate:

```sh
codesign --force --options runtime --timestamp --sign "Developer ID Application: <Your Name> (<TEAM_ID>)" \
  dist/Baton.app/Contents/Resources/runtime/node
codesign --force --options runtime --timestamp --sign "Developer ID Application: <Your Name> (<TEAM_ID>)" \
  dist/Baton.app
ditto -c -k --keepParent dist/Baton.app dist/Baton-macos.zip
xcrun notarytool submit dist/Baton-macos.zip --keychain-profile "baton-notary" --wait
xcrun stapler staple dist/Baton.app
```

The local service stores state and logs under `~/.local/state/baton` (or `$XDG_STATE_HOME/baton`).

## MCP sidebar and `--sidebar <url>`

Opening Baton once registers it in the agentlink registry, including an optional `desktop` launcher when the packaged app is present (or `BATON_DESKTOP_APP` is set). Install Santaro, add it to your MCP Apps host, and use **open_baton**: Santaro finds the sidebar, daemon, port, and desktop launcher from that entry. The desktop window can be closed while the sidebar is in use.

Both `Baton.exe` and `Baton.app/Contents/MacOS/Baton` accept `--sidebar <url>` (loopback `http`/`https` URLs only) to open a narrow window docked to the right edge of the primary screen.

## Auto-update

On Windows, `scripts/update-local.ps1` rebuilds and updates the local Baton desktop install (`%LOCALAPPDATA%\Programs\Baton`), Santaro, and Keegan from their local repositories (discovered through the agentlink registry, or `SANTARO_REPO` / `KEEGAN_REPO` overrides). It builds everything before stopping running processes and logs to `%LOCALAPPDATA%\baton\update.log`. Use `-Only baton|santaro|keegan`, `-NoRestart`, or `-Quiet` as needed; Santaro builds in place and running sessions reload it on their own; after a Keegan update, reconnect its MCP server in Claude Desktop/Code.

To run the updater automatically in the background after commits in any of the three repositories, install the git `post-commit` hooks with `scripts/install-update-hooks.ps1` (pass `-Uninstall` to remove them).
