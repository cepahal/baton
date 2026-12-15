import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { type AgentCommand, agentlinkHome, readService } from "./agentlink.js";
import { loadVersioned, saveVersioned, type VersionedSpec } from "./versioned-file.js";

/**
 * The user's Obsidian reference vault, and the Keegan graph server that
 * searches it, so the orchestrator answers project questions from indexed
 * notes instead of reading code.
 */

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
export const KEEGAN_TOOLS = ["search_project", "list_projects", "santaro_activity"].map(
  (name) => `mcp__${KEEGAN_SERVER}__${name}`,
);

export type Reference = {
  /** The vault folder, when known. */
  vault?: string;
  /** How the vault was found. */
  source: "chosen" | "keegan" | "none";
  /** The Keegan graph server from the user's Claude config, when present. */
  graph?: McpServer;
  /** Project names from the vault's Projects Home, for search_project. */
  projects: string[];
};

/** Keegan as it registered itself in the agentlink registry: its MCP server, vault and projects. */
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

/** The `[[links]]` in a Projects Home note, when Keegan's own index can't be read. */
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
        } catch {
          /* An unreadable index only costs the project list. */
        }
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

/** What the orchestrator is told about the vault. */
export function vaultInstructions(reference: Reference): string {
  if (!reference.vault) return "";
  const parts = [`The user's Obsidian reference vault is ${reference.vault}.`];
  if (reference.graph) {
    parts.push(
      "Before planning work in, or answering questions about, an indexed project, call search_project with the exact project name and a focused question; it returns source locations and linked notes for a few hundred tokens. Pass those locations to workers so they read only what matters.",
    );
    if (reference.projects.length)
      parts.push(`Indexed projects: ${reference.projects.join(", ")}.`);
  } else {
    parts.push(
      "Tell workers to start from Keegan/Projects/Projects Home.md in that vault for project context before reading code.",
    );
  }
  return parts.join(" ");
}
