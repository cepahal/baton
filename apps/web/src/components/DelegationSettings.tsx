import {
  type AgentCatalogData,
  assignDelegationSlot,
  type DelegationOrder,
  DelegationOrderResponse,
} from "@baton/core";
import { useEffect, useState } from "react";
import { batonFetch } from "../lib/mcp-app.js";

const AGENT_DRAG_TYPE = "application/x-baton-delegation-agent";
const DEFAULT_LABELS = new Map([
  ["codex:default", "Codex"],
  ["antigravity:default", "agy"],
]);

export function DelegationSettings({
  catalog,
  catalogError,
}: {
  catalog: AgentCatalogData | undefined;
  catalogError: string;
}) {
  const [order, setOrder] = useState<DelegationOrder>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const choices = [
    { id: "ollama:qwen3.5:4b", label: "Local · Qwen 3.5 4B" },
    ...(catalog?.available.filter(
      (choice) =>
        catalog.selected.includes(choice.id) &&
        (["codex", "claude-code", "antigravity"].includes(choice.backend) ||
          !!choice.model?.startsWith("ollama/")) &&
        choice.id !== "ollama:qwen3.5:4b" &&
        choice.model !== "ollama/qwen3.5:4b",
    ) ?? []),
  ];
  const label = (id: string) =>
    catalog?.available.find((choice) => choice.id === id)?.label ?? DEFAULT_LABELS.get(id) ?? id;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await batonFetch("/local/delegation-order", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 404)
          throw new Error(
            "The running Baton daemon lacks delegation settings. Restart the updated daemon.",
          );
        if (!response.ok) throw new Error("Could not load delegation order.");
        setOrder(DelegationOrderResponse.parse(await response.json()).order);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "Could not load delegation order.");
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  async function assign(slot: number, id: string) {
    if (!order || saving || (!order.includes(id) && !choices.some((choice) => choice.id === id)))
      return;
    const next = assignDelegationSlot(order, slot, id);
    if (next === order) return;
    await save(next);
  }

  async function save(next: DelegationOrder) {
    setSaving(true);
    setError("");
    try {
      const response = await batonFetch("/local/delegation-order", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(next),
      });
      if (!response.ok) throw new Error("Could not save delegation order.");
      setOrder(DelegationOrderResponse.parse(await response.json()).order);
    } catch {
      setError("Could not save delegation order.");
    } finally {
      setSaving(false);
    }
  }

  function dragAgent(event: React.DragEvent, id: string) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(AGENT_DRAG_TYPE, id);
  }

  function middleSlot(order: DelegationOrder, slot: number) {
    const id = order[slot]!;
    const slotLabel = `Slot ${slot + 1}`;
    return (
      <fieldset
        key={id}
        className="delegation-slot delegation-drag"
        draggable={!saving}
        onDragStart={(event) => dragAgent(event, id)}
        onDragOver={(event) => {
          if (!saving && event.dataTransfer.types.includes(AGENT_DRAG_TYPE)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          }
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes(AGENT_DRAG_TYPE)) return;
          event.preventDefault();
          void assign(slot, event.dataTransfer.getData(AGENT_DRAG_TYPE));
        }}
      >
        <span title="Drag to swap slots" aria-hidden="true">
          ⠿
        </span>
        <select
          aria-label={slotLabel}
          value={id}
          disabled={saving || !catalog}
          onChange={(event) => void assign(slot, event.currentTarget.value)}
        >
          {!choices.some((choice) => choice.id === id) && <option value={id}>{label(id)}</option>}
          {choices.map((choice) => (
            <option key={choice.id} value={choice.id}>
              {choice.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-label={"Remove " + slotLabel}
          disabled={saving || order.length === 1}
          onClick={() => void save(order.filter((x) => x !== id))}
        >
          ×
        </button>
      </fieldset>
    );
  }

  return (
    <div className="delegation-settings">
      <h2>Delegation order</h2>
      <p>
        Project tasks try workers from left to right until one succeeds. Include only local workers
        to keep tasks on this computer. Choose a project folder in the composer to use this order.
      </p>
      {order && (
        <div className="delegation-slots">
          {order.map((_, i) => middleSlot(order, i))}
          <button
            type="button"
            disabled={saving || !choices.some((c) => !order.includes(c.id))}
            onClick={() => {
              const next = choices.find((c) => !order.includes(c.id));
              if (next) void save([...order, next.id]);
            }}
          >
            + Add worker
          </button>
        </div>
      )}
      {!order && !error && <p role="status">Loading delegation order…</p>}
      <h3>Selected agent models</h3>
      {catalog && choices.length === 0 && <p>No agent models selected.</p>}
      <ul className="delegation-models">
        {choices.map((choice) => (
          <li
            className="delegation-drag"
            key={choice.id}
            draggable={!!order && !saving}
            onDragStart={(event) => dragAgent(event, choice.id)}
          >
            {choice.label}
          </li>
        ))}
      </ul>
      {saving && <p role="status">Saving delegation order…</p>}
      {(error || catalogError) && <p role="alert">{error || catalogError}</p>}
    </div>
  );
}
