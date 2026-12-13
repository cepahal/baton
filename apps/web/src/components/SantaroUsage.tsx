import type { SantaroUsage as Usage } from "@baton/core";
import { AgentIcon } from "./AgentIcon.js";

const MODELS = [
  { id: "codex", agent: "codex", label: "Codex" },
  { id: "claude", agent: "claude-code", label: "Claude" },
  { id: "agy", agent: "agy", label: "agy" },
] as const;
const HOUR = 3600;
const HOURS = 7 * 24;
const tokens = new Intl.NumberFormat();
const stamp = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  hour: "numeric",
  minute: "numeric",
});

export function SantaroUsage({ usage, now }: { usage?: Usage | undefined; now: number }) {
  return (
    <section className="usage-panel" aria-label="Santaro usage">
      <div className="usage-heading">
        <h2>Model usage</h2>
        <span>Quota estimates · token history for the past 7 days</span>
      </div>
      <div className="usage-grid">
        {MODELS.map(({ id, agent, label }) => {
          const quota = usage?.models.find((model) => model.model === id);
          const history = (usage?.history ?? []).filter((point) => point.model === id);
          return (
            <article key={id} className={`usage-card usage-${id}`}>
              <h3>
                <AgentIcon agent={agent} /> {label}
              </h3>
              <Quota name="5-hour limit" value={quota?.five_hour_pct} />
              <Quota name="Weekly limit" value={quota?.weekly_pct} />
              <TokenChart history={history} now={now} model={label} />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function Quota({ name, value }: { name: string; value?: number | undefined }) {
  const label = value === undefined ? "Unavailable" : `${Math.round(value)}%`;
  return (
    <div className="usage-quota">
      <div>
        <span>{name}</span>
        <strong>{label}</strong>
      </div>
      {value === undefined ? (
        <span className="usage-empty-meter" />
      ) : (
        <meter
          min={0}
          max={100}
          value={Math.max(0, Math.min(value, 100))}
          aria-label={name}
          aria-valuetext={label}
        />
      )}
    </div>
  );
}

function TokenChart({
  history,
  now,
  model,
}: {
  history: readonly Usage["history"][number][];
  now: number;
  model: string;
}) {
  const width = 252;
  const height = 62;
  const end = Math.floor(now / 1000 / HOUR) * HOUR;
  const start = end - (HOURS - 1) * HOUR;
  const points = history.filter((point) => point.at >= start && point.at <= end);
  const peak = Math.max(1, ...points.map((point) => point.tokens));
  const total = points.reduce((sum, point) => sum + point.tokens, 0);
  return (
    <figure className="usage-chart">
      <figcaption>
        <span>Token spend</span>
        <strong>{points.length ? tokens.format(total) : "—"}</strong>
      </figcaption>
      {points.length ? (
        <>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${model} tokens per hour over the past seven days. ${tokens.format(total)} tokens total.`}
          >
            <path d={`M0 20H${width} M0 40H${width} M0 61H${width}`} className="usage-chart-grid" />
            {points.map((point) => {
              const barWidth = width / HOURS;
              const barHeight = Math.max(1, (point.tokens / peak) * (height - 5));
              return (
                <rect
                  key={point.at}
                  x={((point.at - start) / HOUR) * barWidth}
                  y={height - barHeight}
                  width={Math.max(1, barWidth - 0.25)}
                  height={barHeight}
                  rx={0.5}
                >
                  <title>
                    {stamp.format(point.at * 1000)} · {tokens.format(point.tokens)} tokens
                  </title>
                </rect>
              );
            })}
          </svg>
          <div className="usage-chart-axis">
            <span>7 days ago</span>
            <span>Now</span>
          </div>
        </>
      ) : (
        <p className="usage-chart-empty">No token reports yet</p>
      )}
    </figure>
  );
}
