import type { AgentId, SantaroUsage as Usage } from "@baton/core";
import { useState } from "react";
import { AgentIcon } from "./AgentIcon.js";

type Model = Usage["sessions"][number]["model"];

const MODELS: readonly { id: Model; agent: AgentId; label: string; color: string }[] = [
  { id: "codex", agent: "codex", label: "Codex", color: "#2d6fb8" },
  { id: "claude", agent: "claude-code", label: "Claude", color: "#c2562f" },
  { id: "agy", agent: "agy", label: "Antigravity", color: "#1a8a5e" },
  { id: "opencode", agent: "local", label: "OpenCode", color: "#7656c4" },
  { id: "ollama", agent: "local", label: "Local model", color: "#c43d8f" },
];
const named = (model: Model): Model => (model === "local" ? "ollama" : model);
const HOUR = 3600;
const HOURS = 7 * 24;
const SESSION_ROWS = 10;
const tokens = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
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
        <span>
          {usage
            ? "Limits as reported by each CLI where available · tokens for the past 7 days"
            : "Santaro is offline: start it from Claude to see limits"}
        </span>
      </div>
      <div className="usage-grid">
        {MODELS.filter(
          ({ id }) => id !== "opencode" || usage?.models.some((quota) => quota.model === id),
        ).map(({ id, agent, label, color }) => {
          const quota = usage?.models.find((model) => model.model === id);
          const history = (usage?.history ?? []).filter((point) => named(point.model) === id);
          const cooldown = quota?.cooldown_until_unix ?? undefined;
          return (
            <article key={id} className="usage-card" style={{ "--usage-accent": color } as never}>
              <h3>
                <AgentIcon agent={agent} /> {label}
              </h3>
              {(id === "opencode" || id === "ollama") && (
                <p className="usage-local-note">Runs on this machine: no quota</p>
              )}
              {id !== "opencode" && id !== "ollama" && (
                <>
                  <Quota
                    name="5-hour limit"
                    value={quota?.five_hour_pct}
                    source={quota?.five_hour_source}
                    reset={quota?.five_hour_reset_at_unix ?? undefined}
                    threshold={undefined}
                  />
                  <Quota
                    name="Weekly limit"
                    value={quota?.weekly_pct}
                    source={quota?.weekly_source}
                    reset={quota?.weekly_reset_at_unix ?? undefined}
                    threshold={usage?.threshold_pct}
                  />
                </>
              )}
              {cooldown !== undefined && cooldown * 1000 > now && (
                <p className="usage-cooldown" role="status">
                  ⏸ Paused after a failure until {stamp.format(cooldown * 1000)}
                </p>
              )}
              <TokenChart history={history} now={now} model={label} />
            </article>
          );
        })}
      </div>
      <SessionTokens sessions={usage?.sessions ?? []} />
    </section>
  );
}

function Quota({
  name,
  value,
  source,
  reset,
  threshold,
}: {
  name: string;
  value?: number | undefined;
  source?: "observed" | "estimated" | undefined;
  reset?: number | undefined;
  threshold?: number | undefined;
}) {
  const label = value === undefined ? "Unavailable" : `${Math.round(value)}%`;
  const detail =
    value === undefined
      ? undefined
      : [
          source === "observed" ? "reported by the CLI" : "Santaro estimate",
          reset ? `resets ${stamp.format(reset * 1000)}` : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
  const over = value !== undefined && threshold !== undefined && value >= threshold;
  return (
    <div className="usage-quota">
      <div>
        <span>{name}</span>
        <strong className={over ? "usage-over" : undefined}>
          {over ? "⚠ " : ""}
          {label}
        </strong>
      </div>
      {value === undefined ? (
        <span className="usage-empty-meter" />
      ) : (
        <meter
          min={0}
          max={100}
          value={Math.max(0, Math.min(value, 100))}
          aria-label={name}
          aria-valuetext={`${label}, ${detail}`}
        />
      )}
      {detail && (
        <small className={`usage-source usage-source-${source ?? "estimated"}`}>{detail}</small>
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
  const hours = new Map<number, number>();
  for (const point of history) {
    if (point.at < start || point.at > end) continue;
    hours.set(point.at, (hours.get(point.at) ?? 0) + point.tokens);
  }
  const points = [...hours].map(([at, count]) => ({ at, tokens: count }));
  const peak = Math.max(1, ...points.map((point) => point.tokens));
  const total = points.reduce((sum, point) => sum + point.tokens, 0);
  return (
    <figure className="usage-chart">
      <figcaption>
        <span>Tokens per hour</span>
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
                  width={Math.max(1.5, barWidth - 0.25)}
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

type SessionRow = {
  id: string;
  label: string;
  at: number;
  status: string;
  total: number;
  parts: { model: (typeof MODELS)[number]; tokens: number }[];
};

function sessionRows(sessions: Usage["sessions"]): SessionRow[] {
  const byTask = new Map<string, SessionRow>();
  for (const entry of sessions) {
    const model = MODELS.find((m) => m.id === named(entry.model));
    if (!model) continue;
    const row = byTask.get(entry.task_id) ?? {
      id: entry.task_id,
      label: entry.title ?? `${entry.category.replaceAll("_", " ")} · ${entry.task_id.slice(0, 6)}`,
      at: entry.at,
      status: entry.status,
      total: 0,
      parts: [],
    };
    row.at = Math.max(row.at, entry.at);
    row.total += entry.tokens;
    const part = row.parts.find((p) => p.model === model);
    if (part) part.tokens += entry.tokens;
    else row.parts.push({ model, tokens: entry.tokens });
    byTask.set(entry.task_id, row);
  }
  for (const row of byTask.values()) {
    row.parts.sort((a, b) => MODELS.indexOf(a.model) - MODELS.indexOf(b.model));
  }
  return [...byTask.values()].sort((a, b) => b.at - a.at).slice(0, SESSION_ROWS);
}

function SessionTokens({ sessions }: { sessions: Usage["sessions"] }) {
  const [table, setTable] = useState(false);
  const rows = sessionRows(sessions);
  const present = MODELS.filter((model) =>
    rows.some((row) => row.parts.some((p) => p.model === model)),
  );
  const peak = Math.max(1, ...rows.map((row) => row.total));
  return (
    <figure className="usage-sessions">
      <figcaption>
        <span>Tokens per session, by model</span>
        {rows.length > 0 && (
          <button type="button" className="usage-toggle" onClick={() => setTable((v) => !v)}>
            {table ? "Show chart" : "Show table"}
          </button>
        )}
      </figcaption>
      {rows.length === 0 ? (
        <p className="usage-chart-empty">No delegated sessions with token reports this week</p>
      ) : table ? (
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">Session</th>
              {present.map((model) => (
                <th key={model.id} scope="col">
                  {model.label}
                </th>
              ))}
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">{row.label}</th>
                {present.map((model) => (
                  <td key={model.id}>
                    {tokens.format(row.parts.find((p) => p.model === model)?.tokens ?? 0)}
                  </td>
                ))}
                <td>{tokens.format(row.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <>
          <ul className="usage-legend" aria-label="Models">
            {present.map((model) => (
              <li key={model.id}>
                <span className="usage-swatch" style={{ background: model.color }} />
                {model.label}
              </li>
            ))}
          </ul>
          <ol className="usage-session-rows">
            {rows.map((row) => (
              <li key={row.id}>
                <span className="usage-session-label" title={`${row.label} · ${row.status}`}>
                  {row.label}
                </span>
                <span
                  className="usage-session-bar"
                  role="img"
                  aria-label={`${row.label}: ${row.parts
                    .map((p) => `${p.model.label} ${tokens.format(p.tokens)}`)
                    .join(", ")} tokens`}
                >
                  {row.parts.map((part) => (
                    <span
                      key={part.model.id}
                      className="usage-session-segment"
                      style={{
                        width: `${(part.tokens / peak) * 100}%`,
                        background: part.model.color,
                      }}
                      title={`${part.model.label} · ${tokens.format(part.tokens)} tokens`}
                    />
                  ))}
                </span>
                <span className="usage-session-total">{compact.format(row.total)}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </figure>
  );
}
