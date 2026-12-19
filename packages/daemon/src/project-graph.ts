import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import type { GraphProjects, ProjectGraph, SessionInfo } from "@baton/core";
import { z } from "zod";
import { agentlinkHome, readService } from "./agentlink.js";

/** Folders the map never walks: dependencies, build output, caches, VCS. */
const SKIP = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".turbo",
  ".cache",
  ".gradle",
  ".idea",
  ".vs",
  "bin",
  "obj",
  "graphify-out",
]);
const MAX_FILES = 3000;
const MAX_SYMBOLS = 6000;
const MAX_LINKS = 12000;

const KeeganInfo = z.object({
  vault: z.string().nullish(),
  projects: z.array(z.object({ name: z.string().min(1), root: z.string().min(1) })).default([]),
});

const KeeganGraph = z.object({
  nodes: z.array(
    z.object({
      id: z.string(),
      label: z.string().optional(),
      source_file: z.string().nullish(),
      source_location: z.string().nullish(),
    }),
  ),
  links: z.array(
    z.object({
      source: z.string(),
      target: z.string(),
      relation: z.string().optional(),
    }),
  ),
});

type Keegan = { vault?: string; projects: { name: string; root: string }[] };

function keegan(home: string): Keegan {
  const service = readService("keegan", home);
  const info = KeeganInfo.safeParse(service?.info ?? {});
  if (!info.success) return { projects: [] };
  return {
    ...(info.data.vault ? { vault: info.data.vault } : {}),
    projects: info.data.projects,
  };
}

/** Where Keegan caches code graphs: `KEEGAN_CACHE`, else its per-platform default. */
export function keeganCache(env = process.env): string {
  if (env.KEEGAN_CACHE) return env.KEEGAN_CACHE;
  if (process.platform === "win32")
    return join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Keegan", "graphs");
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Caches", "Keegan", "graphs");
  return join(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "keegan", "graphs");
}

const isCaseInsensitive = (platform: NodeJS.Platform) =>
  platform === "win32" || platform === "darwin";

export const key = (path: string, platform: NodeJS.Platform = process.platform) => {
  const pathLib = platform === "win32" ? win32 : posix;
  const p = pathLib.resolve(path).replaceAll("\\", "/").replace(/\/$/, "");
  return isCaseInsensitive(platform) ? p.toLowerCase() : p;
};

/** Keegan's indexed projects, then folders local sessions worked in. */
export function graphProjects(
  sessions: readonly SessionInfo[],
  home = agentlinkHome(),
  platform: NodeJS.Platform = process.platform,
): GraphProjects {
  const seen = new Set<string>();
  const out: GraphProjects["projects"] = [];
  const add = (name: string, root: string, indexed: boolean) => {
    const k = key(root, platform);
    if (!isAbsolute(root) || seen.has(k) || out.length >= 500) return;
    seen.add(k);
    out.push({ name, root, keegan: indexed });
  };
  const recent = [...sessions].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  for (const s of recent)
    if (!s.sessionId.startsWith("santaro")) add(s.projectName, s.projectPath, false);
  const indexed = new Map(keegan(home).projects.map((p) => [key(p.root, platform), p.name]));
  for (const p of out) if (indexed.has(key(p.root, platform))) p.keegan = true;
  for (const p of keegan(home).projects) add(p.name, p.root, true);
  return { projects: out.filter((p) => existsDir(p.root)) };
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `root` is one of the projects the map offers: the route draws nothing else. */
export function isGraphProject(
  root: string,
  projects: GraphProjects,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return projects.projects.some((p) => key(p.root, platform) === key(root, platform));
}

/** The project's folders and files, plus Keegan's symbols, code links and folder notes. */
export function buildProjectGraph(
  root: string,
  name: string,
  home = agentlinkHome(),
  platform: NodeJS.Platform = process.platform,
): ProjectGraph {
  const nodes: ProjectGraph["nodes"] = [];
  const links: ProjectGraph["links"] = [];
  const files = new Map<string, string>(); // relative path (lowercase on Windows/macOS) → node id
  let truncated = false;
  const folderId = (rel: string) => `d:${rel}`;
  nodes.push({ id: folderId(""), kind: "folder", label: name, path: "" });

  const walk = (dir: string, rel: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.size >= MAX_FILES) {
        truncated = true;
        return;
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP.has(entry.name) || entry.name.startsWith("target") || depth >= 10) continue;
        if (entry.name.startsWith(".") && entry.name !== ".github" && entry.name !== ".claude")
          continue;
        nodes.push({
          id: folderId(childRel),
          kind: "folder",
          label: entry.name,
          parent: folderId(rel),
          path: childRel,
        });
        walk(join(dir, entry.name), childRel, depth + 1);
      } else if (entry.isFile()) {
        const id = `f:${childRel}`;
        nodes.push({ id, kind: "file", label: entry.name, parent: folderId(rel), path: childRel });
        files.set(fold(childRel, platform), id);
      }
    }
  };
  walk(root, "", 0);
  // Drop folders that ended up empty (everything inside skipped).
  const used = new Set(nodes.filter((n) => n.parent).map((n) => n.parent));
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = nodes.length - 1; i > 0; i--) {
      const n = nodes[i];
      if (n?.kind === "folder" && !used.has(n.id)) {
        nodes.splice(i, 1);
        changed = true;
        used.clear();
        for (const m of nodes) if (m.parent) used.add(m.parent);
      }
    }
  }

  const k = keegan(home);
  const indexed = k.projects.find((p) => key(p.root, platform) === key(root, platform));
  let graph = false;
  let notes = false;
  if (indexed) {
    graph = addCodeGraph(
      join(keeganCache(), indexed.name, "graph.json"),
      files,
      nodes,
      links,
      platform,
    );
    if (k.vault) notes = addNotes(join(k.vault, "Projects", indexed.name, "Parts"), nodes);
    if (!notes && k.vault)
      notes = addNotes(join(k.vault, "Keegan", "Projects", indexed.name, "Parts"), nodes);
  }
  return { name, root, keegan: { graph, notes }, truncated, nodes, links };
}

export const fold = (rel: string, platform: NodeJS.Platform = process.platform) =>
  isCaseInsensitive(platform) ? rel.toLowerCase() : rel;

function addCodeGraph(
  file: string,
  files: Map<string, string>,
  nodes: ProjectGraph["nodes"],
  links: ProjectGraph["links"],
  platform: NodeJS.Platform,
): boolean {
  let parsed: z.infer<typeof KeeganGraph>;
  try {
    const result = KeeganGraph.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!result.success) return false;
    parsed = result.data;
  } catch {
    return false;
  }
  // Each Keegan node belongs to a file; a node whose id names the file itself is that file.
  const owner = new Map<string, string>();
  let symbols = 0;
  for (const n of parsed.nodes) {
    const fileId = n.source_file
      ? files.get(fold(n.source_file.replaceAll("\\", "/"), platform))
      : undefined;
    if (!fileId) continue;
    const isFile = n.source_location === "L1" && n.label === n.source_file?.split("/").pop();
    if (isFile || symbols >= MAX_SYMBOLS) {
      owner.set(n.id, fileId);
      continue;
    }
    const id = `s:${n.id}`;
    nodes.push({
      id,
      kind: "symbol",
      label: (n.label ?? n.id).slice(0, 80),
      parent: fileId,
      path: `${n.source_file}${n.source_location ? `#${n.source_location}` : ""}`,
    });
    owner.set(n.id, fileId);
    symbols++;
  }
  // Fold symbol-level edges into weighted file-to-file links.
  const weights = new Map<string, number>();
  for (const l of parsed.links) {
    const kind =
      l.relation === "calls" || l.relation === "indirect_call"
        ? "calls"
        : l.relation?.startsWith("import") ||
            l.relation === "re_exports" ||
            l.relation === "dynamic_import"
          ? "imports"
          : l.relation === "references" || l.relation === "implements"
            ? "references"
            : undefined;
    if (!kind) continue;
    const a = owner.get(l.source);
    const b = owner.get(l.target);
    if (!a || !b || a === b) continue;
    const k = `${a}\u0000${b}\u0000${kind}`;
    weights.set(k, (weights.get(k) ?? 0) + 1);
  }
  for (const [k, weight] of weights) {
    if (links.length >= MAX_LINKS) break;
    const [source, target, kind] = k.split("\u0000") as [
      string,
      string,
      "imports" | "calls" | "references",
    ];
    links.push({ source, target, kind, weight });
  }
  return true;
}

/** One note node per Keegan folder note (`Parts/<folder>/Component.md`), hung on its folder. */
function addNotes(parts: string, nodes: ProjectGraph["nodes"]): boolean {
  if (!existsDir(parts)) return false;
  const folders = new Set(nodes.filter((n) => n.kind === "folder").map((n) => n.id));
  let found = false;
  const walk = (dir: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "Component.md") {
        const rel = relative(parts, dir).split(sep).join("/");
        const folder = `d:${rel}`;
        if (!folders.has(folder)) continue;
        nodes.push({
          id: `n:${rel}`,
          kind: "note",
          label: `${rel ? rel.split("/").pop() : "Home"}.md`,
          parent: folder,
          path: full,
        });
        found = true;
      }
    }
  };
  walk(parts);
  return found;
}
