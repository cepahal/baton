import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RemoteComputePanel } from "../src/components/RemoteComputePanel.js";
import { useLocalPoll } from "../src/hooks/useLocalSessions.js";

vi.mock("../src/hooks/useLocalSessions.js", () => ({ useLocalPoll: vi.fn() }));

function render(
  overview: unknown,
  enabled = true,
  classifications: Record<string, "open" | "non-open"> = {},
) {
  vi.mocked(useLocalPoll).mockImplementation((path) =>
    path === "/local/remote"
      ? overview
      : {
          settings: { enabled, mode: "admin", classifications },
          forced: false,
          running: enabled,
        },
  );
  return renderToStaticMarkup(<RemoteComputePanel />);
}

it("explains how to reach pairing when the daemon reports shared compute is off", () => {
  const html = render({ enabled: false }, false);
  expect(html).toContain("Shared compute settings");
  expect(html).toContain("Pair machines");
  expect(html).toContain("Turn on shared compute to pair machines.");
});

it("keeps pairing and dispatch accessible with named models in a collapsed list", () => {
  const html = render({
    enabled: true,
    identity: { machineId: "local", name: "Local", fingerprint: "fingerprint" },
    tailnet: { running: true, peers: [] },
    peers: { peers: [], pending: [], audit: [] },
    workspace: { configured: false, ready: false, mode: "none" },
    listener: { running: false, port: 7778 },
    models: [
      {
        id: "remote:opencode:provider/model:latest",
        label: "Named model",
        classification: "unknown",
        backend: "opencode",
        efforts: ["default"],
      },
    ],
    tasks: [],
  });
  expect(html).toContain("Pair machines");
  expect(html).toContain("Dispatch to a worker");
  expect(html).toContain('<details class="remote-classes"><summary>Model openness</summary>');
  expect(html).toContain("Named model");
});

it("reports a malformed overview while keeping the settings available", () => {
  const html = render({ enabled: true });
  expect(html).toContain("Shared compute settings");
  expect(html).toContain("Could not read the Network status from the daemon.");
});

it("classifies each named model on its own, not by its backend", () => {
  // The bug: every row used `remote:<backend>` as its key, so the Codex models all shared
  // one setting and changing one changed them all.
  const model = (name: string) => ({
    id: `remote:codex:${name}`,
    label: name,
    classification: "unknown",
    backend: "codex",
    efforts: ["default"],
  });
  const html = render(
    {
      enabled: true,
      identity: { machineId: "local", name: "Local", fingerprint: "fingerprint" },
      tailnet: { running: true, peers: [] },
      peers: { peers: [], pending: [], audit: [] },
      workspace: { configured: false, ready: false, mode: "none" },
      listener: { running: false, port: 7778 },
      models: [model("gpt-a"), model("gpt-b")],
      tasks: [],
    },
    true,
    { "remote:codex:gpt-a": "open", "remote:codex": "non-open" },
  );
  const rows = html.split("<label>").filter((row) => row.startsWith("gpt-"));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain('<option value="open" selected="">');
  expect(rows[1]).toContain('<option value="non-open" selected="">');
});
