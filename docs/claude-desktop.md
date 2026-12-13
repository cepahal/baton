# Baton in Claude Desktop

Baton runs in Claude Desktop as a Santaro MCP App. The embedded view starts on
**My Sessions** and uses Claude's MCP connection for live updates and actions.
It reads the local Baton daemon, which already knows which team hub to use.
Baton's standalone browser viewer and its WebSocket connection are also available.

## Build once and connect

1. From the Baton checkout, run:

   ```powershell
   pnpm install
   pnpm build
   pnpm build:mcp-app
   ```

   The MCP build produces `apps/web/dist-mcp/index.html`. The file includes the
   interface, JavaScript, styles, and images. It can be built independently of
   the regular browser viewer.

2. From the Santaro checkout, run:

   ```powershell
   cargo build --release
   ```

   Santaro reads the HTML bundle at launch. The default path assumes the Baton
   checkout is named `baton` and sits next to Santaro. For another layout, point
   `BATON_MCP_APP_HTML` at the built HTML file in the Claude Desktop MCP server
   environment.

3. Opening Baton starts the local daemon in the background if it is absent.
   It reuses a daemon listening on the configured local port. A normal Claude
   Desktop session uses the existing builds. Rebuild after changing the code.

   To auto-start a team-connected daemon, set `BATON_AUTOSTART_ARGS` in the
   Santaro MCP server environment to a JSON array such as
   `["--server","wss://your-team.example","--name","your-daemon-name"]`, and
   supply your existing `BATON_TOKEN` through the MCP server environment.
   Rebuild and restart the team hub so it can serve the MCP snapshot.

4. Point the `santaro` entry in Claude Desktop's MCP configuration at the
   rebuilt executable. With sibling checkouts on the default port, the
   `env` entries below can be omitted. Use the same port in Santaro and Baton
   if you run a daemon separately on a different port. Set `BATON_NODE` to an
   absolute Node.js executable path if Claude cannot find Node.js on its PATH.
   If the daemon entry is outside the sibling Baton checkout, set
   `BATON_DAEMON_ENTRY` to its built `packages/daemon/dist/index.js`. Set
   `BATON_AUTOSTART` to `0` to manage the daemon yourself.

   ```json
   {
     "mcpServers": {
       "santaro": {
         "command": "C:\\path\\to\\Santaro\\target\\release\\santaro-router.exe",
         "env": {
           "BATON_MCP_APP_HTML": "C:\\path\\to\\baton\\apps\\web\\dist-mcp\\index.html",
           "BATON_PORT": "7777"
         }
       }
     }
   }
   ```

5. Restart Claude Desktop. In a chat, choose Santaro's **open_baton** prompt
   from the **+** menu and submit it. You can also ask Claude to call
   `open_baton` directly. The prompt asks Claude to invoke the launcher tool.
   Santaro requests the side panel automatically. Claude reports both the side
   panel and full screen as fullscreen, so Baton switches layouts by width.
   **Expand** requests fullscreen and opens the canvas. If Claude keeps the app
   in its side panel, you can use Claude's own controls to enlarge it.
   Side-panel availability depends on your Claude experience.
   [Claude MCP Apps display modes](https://claude.com/docs/connectors/building/mcp-apps/display-modes)

## Read the My Sessions canvas

- New Santaro dispatches appear under their Claude orchestrator. The domain tag
  uses the declared work area when present and Baton’s file and project signals
  otherwise. Open a card for its attempt history and output.
- An arrow from the orchestrator shows delegation. Lines between runs show
  declared dependencies, accepted handoffs, or files both runs changed.
  Earlier runs can appear without an orchestrator link if they were recorded
  before Santaro tracked delegation.
- Drag the grip on a local card to **Team Sessions** to publish it. Shared
  Santaro cards are linked in bright orange, and a project keeps each model
  in its own group.
- **Model usage** shows Santaro’s estimated 5-hour and weekly quota usage.
  The token chart shows CLI-reported input and output totals by hour for the
  past seven days. Runs without a recorded token report do not contribute a
  count.

## Verify the panel

- Start a delegated Santaro run. Select it in **My Sessions** and check that
  the active model, status, attempt history, partial output, and estimated
  quota update while the run is in progress.
- Add a sticky note under the selected personal session. Then share the session
  to **Team Sessions**. Personal notes stay on the machine. Notes added from
  a team session appear on the shared canvas and in that session's note list.
- With a teammate connected, open **Team Sessions** and select their session.
  Try **Handoff to…** from another session and send the preview. The receiving
  teammate can open **Handoffs** and accept or decline in the panel. Accepting
  writes `.baton/handoffs/<id>.md` on the receiving daemon. A team-connected
  daemon pairs the embedded viewer with its machine when it first needs a
  handoff action.
- Click **Expand** and check the spatial canvas. Open the browser viewer
  separately to confirm its existing drag-and-drop and live feed still work.

The team tunnel terminates at the existing Baton hub. The iframe talks only to
Claude over the MCP Apps bridge. No team token or localhost endpoint is needed
inside the iframe.
