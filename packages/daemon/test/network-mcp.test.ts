import { describe, expect, it } from "vitest";
import { handleMessage, networkTools } from "../src/network-mcp.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("baton_network MCP server", () => {
  it("lists remote workers and routes a task through the local daemon", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url.endsWith("/local/remote"))
        return json({
          enabled: true,
          workspace: { id: "admin:m0", ready: true },
          peers: { peers: [{ identity: { machineId: "m1", name: "studio" } }] },
          tasks: [
            {
              id: "t1",
              direction: "outgoing",
              state: "completed",
              peerName: "studio",
              modelId: "remote:local",
              integration: "Changes are on branch baton/remote-t1",
            },
          ],
        });
      if (url.endsWith("/capabilities"))
        return json({
          models: [
            { id: "remote:local", label: "Local model", backend: "local" },
            { id: "remote:codex", label: "Codex", backend: "codex" },
          ],
        });
      if (url.endsWith("/local/remote/tasks")) return json({ task: { id: "t1" } }, 202);
      return json({ error: "no" }, 404);
    }) as typeof fetch;
    const tools = networkTools(7777, fetcher);
    const workers = await tools.network_workers();
    expect(workers.machines[0]).toMatchObject({
      name: "studio",
      models: [
        { id: "remote:local", tier: "weak" },
        { id: "remote:codex", tier: "strong" },
      ],
    });
    expect(
      await tools.network_route_task({
        machine_id: "m1",
        model_id: "remote:local",
        working_directory: "app",
        prompt: "add a test",
      }),
    ).toEqual({ task_id: "t1" });
    expect(calls.at(-1)?.body).toMatchObject({ workspaceId: "admin:m0", peerMachineId: "m1" });
    const waited = await tools.network_wait({ ids: ["t1"] });
    expect(waited.all_finished).toBe(true);

    const listed = await handleMessage(tools, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(JSON.stringify(listed)).toContain("network_route_task");
    const bad = await handleMessage(tools, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "network_route_task", arguments: {} },
    });
    expect(JSON.stringify(bad)).toContain("isError");
  });
});
