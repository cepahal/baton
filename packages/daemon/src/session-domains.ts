import {
  type BatonEvent,
  classifyDomain,
  DOMAIN_WINDOW,
  type DomainClassification,
  type DomainLabel,
  type RepoInfo,
  type SessionDomain,
} from "@baton/core";

export interface DomainTieBreaker {
  advise(
    sessionId: string,
    rules: DomainClassification,
    events: readonly BatonEvent[],
  ): DomainLabel | undefined;
  forget?(sessionId: string): void;
}

export const TIE_BREAK_BELOW = 0.5;

type Entry = {
  events: BatonEvent[];
  override?: DomainLabel;
  rules?: { key: string; value: DomainClassification } | undefined;
};

const MAX_REPO_DIRS = 2000;

export class SessionDomains {
  readonly #entries = new Map<string, Entry>();
  readonly #repos = new Map<string, RepoInfo>();

  constructor(readonly tieBreaker?: DomainTieBreaker) {}

  #entry(sessionId: string): Entry {
    let e = this.#entries.get(sessionId);
    if (!e) {
      e = { events: [] };
      this.#entries.set(sessionId, e);
    }
    return e;
  }

  record(event: BatonEvent): void {
    const e = this.#entry(event.sessionId);
    e.events.push(event);
    e.rules = undefined;
    if (e.events.length > 2 * DOMAIN_WINDOW) e.events.splice(0, e.events.length - DOMAIN_WINDOW);
  }

  setRepo(projectPath: string, repo: RepoInfo): void {
    this.#repos.set(projectPath, repo);
    if (this.#repos.size > MAX_REPO_DIRS) {
      const oldest = this.#repos.keys().next().value;
      if (oldest !== undefined) this.#repos.delete(oldest);
    }
  }

  forget(sessionId: string): void {
    this.#entries.delete(sessionId);
    this.tieBreaker?.forget?.(sessionId);
  }

  repo(projectPath: string): RepoInfo | undefined {
    return this.#repos.get(projectPath);
  }

  setOverride(sessionId: string, label: DomainLabel | null): void {
    const e = this.#entry(sessionId);
    if (label === null) delete e.override;
    else e.override = label;
  }

  domain(sessionId: string, projectPath: string): SessionDomain {
    const e = this.#entries.get(sessionId);
    if (e?.override !== undefined) {
      return { label: e.override, confidence: 1, reasons: ["set by hand"], source: "override" };
    }
    const events = (e?.events ?? []).slice(-DOMAIN_WINDOW);
    const relativeCwd = this.#repos.get(projectPath)?.relativeCwd ?? null;
    const key = `${projectPath}|${relativeCwd ?? ""}`;
    let rules = e?.rules?.key === key ? e.rules.value : undefined;
    if (!rules) {
      rules = classifyDomain(events, {
        repoRelativeCwd: relativeCwd,
        repoRoot: repoRoot(projectPath, relativeCwd),
      });
      if (e) e.rules = { key, value: rules };
    }
    if (rules.confidence >= TIE_BREAK_BELOW || !this.tieBreaker || events.length === 0) {
      return { ...rules, source: "rules" };
    }
    const label = this.tieBreaker.advise(sessionId, rules, events);
    if (label === undefined || label === "unknown") return { ...rules, source: "rules" };
    return {
      label,
      confidence: TIE_BREAK_BELOW,
      reasons: [
        `model tie-break (rules said ${rules.label} at ${rules.confidence})`,
        ...rules.reasons,
      ],
      source: "llm",
    };
  }
}

export function repoRoot(projectPath: string, relativeCwd: string | null): string {
  if (!relativeCwd) return projectPath;
  const tail = relativeCwd.split("/");
  const parts = projectPath.split(/[\\/]/);
  const end = parts.slice(-tail.length);
  const same =
    end.length === tail.length && end.every((p, i) => p.toLowerCase() === tail[i]?.toLowerCase());
  return same ? projectPath.slice(0, projectPath.length - relativeCwd.length - 1) : projectPath;
}
