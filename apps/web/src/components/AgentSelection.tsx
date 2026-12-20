import type { AgentCatalogData, AgentChoiceData } from "@baton/core";
import { groupByProvider, type ProviderId } from "../lib/providers.js";

export function AgentCheckboxes({
  choices,
  selected,
  disabled,
  onToggle,
}: {
  choices: AgentChoiceData[];
  selected: string[];
  disabled?: boolean;
  onToggle(id: string, checked: boolean): void;
}) {
  if (choices.length === 0) {
    return <p className="agent-empty">No supported agent CLIs found on this machine.</p>;
  }
  return (
    <ul className="agent-choice-list" aria-label="Available agents">
      {groupByProvider(choices).map((group) => {
        const count = group.choices.filter(
          (choice) => choice.available !== false && selected.includes(choice.id),
        ).length;
        return (
          <li key={group.id} className="provider-row">
            <button type="button" className="provider-trigger" aria-haspopup="true">
              <ProviderLogo id={group.id} />
              <span>{group.label}</span>
              {count > 0 && <small className="provider-count">{count}</small>}
            </button>
            <ul className="provider-flyout" aria-label={`${group.label} models`}>
              {group.choices.map((choice) => {
                const unavailable = choice.available === false;
                return (
                  <li key={choice.id} data-unavailable={unavailable || undefined}>
                    <label title={unavailable ? choice.installHint : undefined}>
                      <input
                        type="checkbox"
                        checked={!unavailable && selected.includes(choice.id)}
                        disabled={disabled || unavailable}
                        onChange={(event) => onToggle(choice.id, event.currentTarget.checked)}
                      />
                      <span>{choice.label}</span>
                      {choice.local && <small>local</small>}
                      {unavailable && choice.installHint && <small>{choice.installHint}</small>}
                    </label>
                  </li>
                );
              })}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}

function ProviderLogo({ id }: { id: ProviderId }) {
  const paths: Record<ProviderId, string> = {
    openai: "M8 1.5l5.5 3.2v6.6L8 14.5l-5.5-3.2V4.7zM8 5v6M5 6.5l3 1.5 3-1.5",
    anthropic: "M2 13L8 2l6 11M4.5 9.5h7",
    ollama: "M4 14V7a4 4 0 018 0v7M6.5 7.5h.01M9.5 7.5h.01",
    cursor: "M3 2l10 6-4.2 1.2L7.5 13.5z",
    external: "M6 3H3v10h10v-3M9 2h5v5M14 2L7.5 8.5",
  };
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[id]} />
    </svg>
  );
}

/** A "+" button in the canvas corner that opens the agent picker. */
export function AgentSelectionButton(props: {
  catalog: AgentCatalogData | undefined;
  error?: string;
  onToggle(id: string, checked: boolean): void;
}) {
  const selected = props.catalog?.selected.length ?? 0;
  return (
    <details className="agent-fab">
      <summary aria-label="Choose agents this chat can delegate to" title="Agents for this chat">
        +{selected > 0 && <span className="agent-fab-count">{selected}</span>}
      </summary>
      <AgentSelectionPanel {...props} />
    </details>
  );
}

export function AgentSelectionPanel({
  catalog,
  error,
  onToggle,
}: {
  catalog: AgentCatalogData | undefined;
  error?: string;
  onToggle(id: string, checked: boolean): void;
}) {
  return (
    <section className="mcp-agent-selector" aria-label="Agent selection">
      <header>
        <strong>Agents for this chat</strong>
        <small>This chat is the orchestrator. Select agents it can delegate to.</small>
      </header>
      {catalog ? (
        <AgentCheckboxes
          choices={catalog.available}
          selected={catalog.selected}
          onToggle={onToggle}
        />
      ) : (
        <p className="agent-empty">Loading installed agents…</p>
      )}
      {error && <small role="alert">{error}</small>}
    </section>
  );
}
