import type { DelegationPicks } from "@baton/core";

function Arrow() {
  return (
    <svg className="delegation-arrow" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3v17m-6-6 6 6 6-6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray="3 3"
      />
    </svg>
  );
}

export function QwenPicks({
  picks,
  dropTarget,
}: {
  picks: DelegationPicks | undefined;
  dropTarget(slot: number): React.HTMLAttributes<HTMLElement>;
}) {
  if (!picks)
    return (
      <li>
        <Arrow />
        <div className="delegation-slot delegation-picked">
          <span>Qwen picks the workers when you delegate a task</span>
        </div>
      </li>
    );
  return picks.agents.map((agent, index) => (
    <li key={agent.id}>
      <Arrow />
      <div className="delegation-slot delegation-picked" {...dropTarget(index + 1)}>
        <span className="delegation-number">{index + 2}</span>
        <span className="delegation-picked-name">{agent.label.replace(/^Local \u00b7 /, "")}</span>
        {agent.local && <span className="delegation-local">Local</span>}
        <span className="delegation-by">Picked by Qwen</span>
      </div>
    </li>
  ));
}
