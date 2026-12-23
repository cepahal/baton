import {
  type AgentCatalogData,
  assignDelegationSlot,
  type DelegationOrder,
  DelegationOrderResponse,
  type DelegationPicks,
} from "@baton/core";
import { useEffect, useState } from "react";
import { batonFetch } from "../lib/mcp-app.js";
import { QwenPicks } from "./QwenPicks.js";
import { TokenSavings } from "./TokenSavings.js";

const AGENT_DRAG_TYPE = "application/x-baton-delegation-agent";
const PICKS_REFRESH_MS = 5000;
const DEFAULT_LABELS = new Map([
  ["codex:gpt-6.1-sol", "Codex · gpt-6.1-sol"],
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
  const [picks, setPicks] = useState<DelegationPicks>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [over, setOver] = useState<number>();
  const choices = [
    { id: "ollama:qwen3.5:4b", label: "Qwen 3.5 4B" },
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
        const loaded = DelegationOrderResponse.parse(await response.json());
        setOrder(loaded.order);
        setPicks(loaded.picks);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "Could not load delegation order.");
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  const automatic = order?.length === 1;
  useEffect(() => {
    if (!automatic) return;
    const timer = setInterval(() => {
      void batonFetch("/local/delegation-order", { cache: "no-store" })
        .then(async (response) => {
          if (response.ok) setPicks(DelegationOrderResponse.parse(await response.json()).picks);
        })
        .catch(() => {});
    }, PICKS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [automatic]);

  async function assign(slot: number, id: string) {
    if (!order || saving || (!order.includes(id) && !choices.some((choice) => choice.id === id)))
      return;
    const next = assignDelegationSlot(order, slot, id);
    if (next === order) return;
    await save(next);
  }

  async function save(next: DelegationOrder) {
    if (saving || next.length > 64) return;
    setSaving(true);
    setError("");
    try {
      const response = await batonFetch("/local/delegation-order", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(next),
      });
      if (!response.ok) {
        const reason = (await response.json().catch(() => null))?.error;
        if (reason === "Invalid delegation order." && next.length !== 2) {
          setError(
            "This daemon rejected the list. Older versions require exactly two workers. Update the Baton daemon to use more or fewer.",
          );
        } else {
          setError(
            typeof reason === "string"
              ? reason
              : `Could not save delegation order (HTTP ${response.status}).`,
          );
        }
        return;
      }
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

  function dropTarget(index: number) {
    return {
      "data-over": over === index,
      onDragOver(event: React.DragEvent) {
        if (saving || !event.dataTransfer.types.includes(AGENT_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(index);
      },
      onDragLeave(event: React.DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(undefined);
      },
      onDrop(event: React.DragEvent) {
        setOver(undefined);
        const dataId = event.dataTransfer.getData(AGENT_DRAG_TYPE);
        if (
          !order ||
          saving ||
          !dataId ||
          (!order.includes(dataId) && !choices.some((c) => c.id === dataId))
        )
          return;
        event.preventDefault();
        const original = order.indexOf(dataId);
        if (original === index) return;
        const next = order.filter((id) => id !== dataId);
        next.splice(index, 0, dataId);
        void save(next);
      },
    };
  }
  const local = (id: string) =>
    id.startsWith("ollama:") || !!catalog?.available.find((c) => c.id === id)?.local;
  const available = choices.filter((c) => !order?.includes(c.id));
  function middleSlot(order: DelegationOrder, slot: number) {
    const id = order[slot]!;
    const slotLabel = "Layer " + (slot + 1);
    return (
      <li key={id}>
        {slot > 0 && (
          <svg className="delegation-arrow" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M12 3v17m-6-6 6 6 6-6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
        <fieldset
          className="delegation-slot"
          draggable={!saving}
          onDragStart={(event) => dragAgent(event, id)}
          onDragEnd={() => setOver(undefined)}
          {...dropTarget(slot)}
        >
          <span className="delegation-grip" title="Drag to reorder" aria-hidden="true">
            ⠿
          </span>
          <span className="delegation-number">{slot + 1}</span>
          <select
            aria-label={slotLabel}
            value={id}
            disabled={saving}
            onChange={(event) => void assign(slot, event.currentTarget.value)}
          >
            {!choices.some((choice) => choice.id === id) && <option value={id}>{label(id)}</option>}
            {choices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.label.replace(/^Local \u00b7 /, "")}
              </option>
            ))}
          </select>

          {local(id) && <span className="delegation-local">Local</span>}
          <button
            type="button"
            className="delegation-remove"
            aria-label={`Remove agent from ${slotLabel}`}
            disabled={saving || order.length === 1}
            onClick={() => void save(order.filter((x) => x !== id))}
          >
            ×
          </button>
        </fieldset>
      </li>
    );
  }
  return (
    <div className="delegation-settings">
      <h2>Delegation order</h2>
      <p>
        The model at the top leads and delegates down the list. With only that model listed, Qwen
        picks the workers for each task. With delegation off, only the lead is used.
      </p>
      {order && (
        <>
          <ol className="delegation-slots">
            {order.map((_, i) => middleSlot(order, i))}
            {automatic && <QwenPicks picks={picks} />}
          </ol>
          {automatic && picks && (
            <p className="delegation-why">
              Last task “{picks.task}”: {picks.reason}.
            </p>
          )}
          <div className="delegation-add" {...dropTarget(order.length)}>
            {automatic
              ? "Drop a worker here to set your own flow"
              : "Drop a worker here to place it last"}
          </div>
        </>
      )}
      {!order && !error && <p role="status">Loading delegation order…</p>}
      <TokenSavings />
      <h3>Available workers</h3>
      <p>
        {available.length
          ? "Drag a worker into the order or click to add it at the end."
          : "All selected workers are in the order."}
      </p>
      <ul className="delegation-models">
        {available.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              disabled={!order || saving}
              draggable={!!order && !saving}
              onDragStart={(event) => dragAgent(event, c.id)}
              onDragEnd={() => setOver(undefined)}
              onClick={() => order && void save([...order, c.id])}
            >
              <span aria-hidden="true">＋</span>
              {c.label.replace(/^Local \u00b7 /, "")}
              {local(c.id) && <span className="delegation-local">Local</span>}
            </button>
          </li>
        ))}
      </ul>
      {saving && <p role="status">Saving order…</p>}
      {(error || catalogError) && <p role="alert">{error || catalogError}</p>}
    </div>
  );
}
