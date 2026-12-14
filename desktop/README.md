# Baton for Windows x64

Extract the entire ZIP and open **Baton.exe**. Baton uses the Windows WebView2 runtime and keeps its local service available to the desktop window and MCP sidebar. The package includes Node and the Santaro router. Delegation uses your signed-in Claude Code CLI and your Santaro configuration in `%USERPROFILE%\.config\santaro\config.toml` or the file selected by `SANTARO_CONFIG`.

Open **My Sessions** and select a saved conversation to continue it. The local service stores orchestrator prompts, replies, settings and pending questions under `%LOCALAPPDATA%\baton`. An interrupted turn can be continued from its card. Workers use their existing Santaro database.

## MCP sidebar

Use the included `runtime\santaro-router.exe` as the command for the Santaro MCP server in your MCP Apps host. Keep your existing Santaro environment settings. Restart the connector and use **open_baton**. The router discovers the packaged sidebar, Node runtime and daemon beside the app. The desktop window can be closed while the sidebar is in use. Set `BATON_PORT` in both launch environments if you use a custom service port.
