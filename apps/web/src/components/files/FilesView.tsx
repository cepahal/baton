import type {
  GraphAgents,
  GraphProjects,
  ProjectGraph,
  SantaroClaims,
  SessionInfo,
} from "@baton/core";
import { useEffect, useMemo, useState } from "react";
import { useLocalPoll } from "../../hooks/useLocalSessions.js";
import { SantaroClaims as ClaimsPanel } from "../SantaroClaims.js";
import { FileGraph } from "./FileGraph.js";

const PICK_KEY = "baton.files-project";

/**
 * The Files tab: a map of one project (folders, files, Keegan's symbols, code links and notes)
 * with the agents working in it crawling across it, above Santaro's file claims.
 */
export function FilesView({
  claims,
  sessions,
}: {
  claims: SantaroClaims | undefined;
  sessions: SessionInfo[];
}) {
  const projects = useLocalPoll<GraphProjects>("/local/graph/projects", 15000)?.projects;
  const [chosen, setChosen] = useState(() => browserStorage()?.getItem(PICK_KEY) ?? "");
  // Default: the project an agent holds claims in, else the most recently active one.
  const root = useMemo(() => {
    if (!projects?.length) return undefined;
    if (projects.some((p) => p.root === chosen)) return chosen;
    const claimed = claims?.claims[0]?.path.toLowerCase();
    // The deepest project folder holding the claim (a home folder contains every project).
    const hit = claimed
      ? projects
          .filter((p) => `${claimed}/`.startsWith(`${p.root.replaceAll("\\", "/").toLowerCase()}/`))
          .sort((a, b) => b.root.length - a.root.length)[0]
      : undefined;
    return (hit ?? projects[0])?.root;
  }, [projects, chosen, claims]);
  useEffect(() => {
    if (chosen) browserStorage()?.setItem(PICK_KEY, chosen);
  }, [chosen]);
  const query = root ? `?root=${encodeURIComponent(root)}` : undefined;
  const graph = useLocalPoll<ProjectGraph>(query && `/local/graph${query}`, 60000);
  const agents =
    useLocalPoll<GraphAgents>(query && `/local/graph/agents${query}`, 1500)?.agents ?? [];
  const counts = useMemo(() => {
    const c = { folder: 0, file: 0, symbol: 0, note: 0 };
    for (const n of graph?.nodes ?? []) c[n.kind]++;
    return c;
  }, [graph]);

  return (
    <div className="files-view">
      <div className="files-bar">
        <select
          className="canvas-filter"
          aria-label="Project"
          value={root ?? ""}
          onChange={(e) => setChosen(e.target.value)}
        >
          {(projects ?? []).map((p) => (
            <option key={p.root} value={p.root}>
              {p.keegan ? "◆ " : ""}
              {p.name}
            </option>
          ))}
        </select>
        {graph && (
          <span className="files-stats">
            {counts.folder} folders · {counts.file} files · {counts.symbol} symbols ·{" "}
            {graph.links.length} code links · {counts.note} notes
            {graph.truncated ? " · truncated" : ""}
          </span>
        )}
        {graph && (
          <span className={`files-keegan${graph.keegan.graph ? " is-on" : ""}`}>
            {graph.keegan.graph
              ? `Keegan graph${graph.keegan.notes ? " + notes" : ""}`
              : "No Keegan index: folders and files only"}
          </span>
        )}
        <span className="files-agents">
          {agents.length === 0
            ? "No agents in this project right now"
            : `${agents.length} agent${agents.length === 1 ? "" : "s"} crawling`}
        </span>
      </div>
      <div className="files-stage">
        {graph ? (
          <FileGraph graph={graph} agents={agents} />
        ) : (
          <p className="files-empty">
            {projects?.length === 0
              ? "No projects yet: start a session or index one with Keegan."
              : "Mapping the project…"}
          </p>
        )}
        <ul className="files-legend" aria-label="Legend">
          <li>
            <i className="dot is-file" />
            file (size: code links)
          </li>
          <li>
            <i className="dot is-red" />
            agent stopped here
          </li>
          <li>
            <i className="dot is-orange" />
            agent intends to change
          </li>
          <li>
            <i className="dot is-trail" />
            recently crawled
          </li>
          <li>
            <i className="line is-spider" />
            spider legs reach nearby files
          </li>
          <li>
            <i className="dot is-note" />
            Keegan note
          </li>
          <li>
            <i className="line is-imports" />
            imports
          </li>
          <li>
            <i className="line is-calls" />
            calls
          </li>
          <li>
            <i className="line is-dashed" />
            isolated agent
          </li>
        </ul>
      </div>
      {claims && (
        <section className="files-claims">
          <ClaimsPanel claims={claims} sessions={sessions} />
        </section>
      )}
    </div>
  );
}

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}
