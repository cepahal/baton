import type { AgentCatalogData, AgentChoiceData } from "@baton/core";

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
      {choices.map((choice) => {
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
