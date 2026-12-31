import { FlowDirection } from "../lib/flow.js";

const LABELS: Record<FlowDirection, string> = {
  "top-to-bottom": "Top to bottom",
  "left-to-right": "Left to right",
};

export function CanvasSettings({
  flow,
  onFlow,
}: {
  flow: FlowDirection;
  onFlow(flow: FlowDirection): void;
}) {
  return (
    <fieldset className="canvas-settings">
      <legend>Card flow</legend>
      {FlowDirection.options.map((option) => (
        <label key={option}>
          <input
            type="radio"
            name="card-flow"
            value={option}
            checked={flow === option}
            onChange={() => onFlow(option)}
          />
          <span>{LABELS[option]}</span>
        </label>
      ))}
    </fieldset>
  );
}
