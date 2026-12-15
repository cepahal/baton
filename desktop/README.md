# Baton for Windows x64

Extract the entire ZIP and open **Baton.exe**. Baton uses the Windows WebView2 runtime and keeps its local service available to the desktop window and MCP sidebar. The package includes Node. While the local service starts, the opening animation plays and holds on the Baton logo until it is ready. Santaro and Keegan are separate downloads: install them to enable delegation and project search, and Baton finds them through the [agentlink registry](../docs/agentlink.md).

Open **My Sessions** and select a saved conversation to continue it. The local service stores orchestrator prompts, replies, settings and pending questions under `%LOCALAPPDATA%\baton`. An interrupted turn can be continued from its card. Workers use their existing Santaro database.

## MCP sidebar

Opening Baton once registers it in the agentlink registry. Install Santaro, add it to your MCP Apps host, and use **open_baton**: Santaro finds the sidebar, daemon and port from that entry. The desktop window can be closed while the sidebar is in use.
