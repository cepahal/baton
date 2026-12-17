import { describe, expect, it } from "vitest";
import { mcpPayload, SantaroMcpClient } from "../src/santaro-mcp-client.js";

describe("Santaro MCP client", () => {
  it("initializes stdio and passes a structured remote task to route_task", async () => {
    const script = [
      'let input = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", chunk => { input += chunk; const lines = input.split(/\\r?\\n/); input = lines.pop(); for (const line of lines) { if (!line.trim()) continue; const m = JSON.parse(line); if (m.id === undefined) continue; const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } } : { structuredContent: { status: "accepted", task_id: "task-1", model: m.params.arguments.preferred_model } }; process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); } });',
    ].join("\n");
    const client = new SantaroMcpClient({
      command: process.execPath,
      args: ["-e", script],
      env: {},
    });
    try {
      await client.initialize();
      const result = mcpPayload(
        await client.callTool("route_task", {
          working_dir: "C:/shared/project",
          preferred_model: "agy",
          async_mode: true,
        }),
      );
      expect(result).toEqual({ status: "accepted", task_id: "task-1", model: "agy" });
    } finally {
      client.close(true);
    }
  });
});
