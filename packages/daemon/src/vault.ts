import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { type AgentCommand, agentlinkHome, readService } from "./agentlink.js";
import { loadVersioned, saveVersioned, type VersionedSpec } from "./versioned-file.js";

export type McpServer = AgentCommand;

const KeeganInfo = z.object({
  vault: z.string().nullish(),
  projects: z.array(z.object({ name: z.string().min(1) })).default([]),
});

const Saved = z.object({ path: z.string().min(1) });
const SPEC: VersionedSpec<z.infer<typeof Saved>> = {
  what: "reference vault",
  version: 1,
  migrations: [(data) => data],
  parse: (data) => {
    const parsed = Saved.safeParse(data);
    return parsed.success ? { value: parsed.data, dropped: 0 } : undefined;
  },
};

export const KEEGAN_SERVER = "keegan";
export const KEEGAN_TOOLS = [
  "search_project",
  "list_projects",
  "santaro_activity",
  "list_templates",
  "rebuild_project",
  "new_note",
].map((name) => `mcp__${KEEGAN_SERVER}__${name}`);

export type Reference = {
  vault?: string;
  source: "chosen" | "keegan" | "none";
  graph?: McpServer;
  projects: string[];
};

export function findKeegan(
  home = agentlinkHome(),
): { graph?: McpServer; vault?: string; projects: string[] } | undefined {
  const service = readService("keegan", home);
  if (!service) return undefined;
  const info = KeeganInfo.safeParse(service.info);
  const vault =
    info.success && info.data.vault && isDirectory(info.data.vault) ? info.data.vault : undefined;
  return {
    ...(service.mcp ? { graph: service.mcp } : {}),
    ...(vault ? { vault } : {}),
    projects: info.success ? info.data.projects.map((p) => p.name).slice(0, 80) : [],
  };
}

export function projectNames(home: string): string[] {
  const names = new Set<string>();
  for (const match of home.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)) {
    const link = match[1]?.trim();
    if (!link || link === "Projects Home") continue;
    names.add(link.replace(/ Home$/, ""));
  }
  return [...names].slice(0, 60);
}

export function isDirectory(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export class ReferenceVault {
  #chosen?: string;
  readonly #ready: Promise<void>;
  constructor(
    readonly file?: string,
    readonly registry = agentlinkHome(),
  ) {
    this.#ready = file
      ? loadVersioned(file, SPEC).then(
          (saved) => {
            if (saved && isDirectory(saved.path)) this.#chosen = saved.path;
          },
          () => {},
        )
      : Promise.resolve();
  }

  async current(): Promise<Reference> {
    await this.#ready;
    const keegan = findKeegan(this.registry);
    const graph = keegan?.graph;
    const found = keegan?.vault;
    const vault = this.#chosen ?? found;
    const source = this.#chosen ? "chosen" : found ? "keegan" : "none";
    let projects = keegan?.projects ?? [];
    if (vault && projects.length === 0) {
      const home = join(vault, "Keegan", "Projects", "Projects Home.md");
      if (existsSync(home)) {
        try {
          projects = projectNames(readFileSync(home, "utf8"));
        } catch {}
      }
    }
    return { ...(vault ? { vault } : {}), source, ...(graph ? { graph } : {}), projects };
  }

  async choose(path: string): Promise<void> {
    if (!isDirectory(path)) throw new Error("Choose an existing folder.");
    await this.#ready;
    this.#chosen = path;
    if (this.file) await saveVersioned(this.file, SPEC.version, { path });
  }
}

export function vaultInstructions(reference: Reference, delegating = true): string {
  if (!reference.vault) return "";
  const parts = [`The user's Obsidian reference vault is ${reference.vault}.`];
  if (reference.graph) {
    parts.push(
      "Before planning work in, or answering questions about, an indexed project, call search_project with the exact project name and a focused question; it returns source locations and linked notes for a few hundred tokens.",
      delegating
        ? "Pass those locations to workers so they read only what matters. Workers can only read Keegan; you alone update it, from your own review of their changes."
        : "You keep Keegan current from your own changes.",
      "When components, public interfaces or cross-component dependencies changed, call rebuild_project for the project and verify with search_project; record a decision worth keeping with new_note.",
    );
    if (reference.projects.length)
      parts.push(`Indexed projects: ${reference.projects.join(", ")}.`);
  } else {
    parts.push(
      delegating
        ? "Tell workers to start from Keegan/Projects/Projects Home.md in that vault for project context before reading code."
        : "Start from Keegan/Projects/Projects Home.md in that vault for project context before reading code.",
    );
  }
  return parts.join(" ");
}
