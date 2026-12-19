import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatonEvent, SessionInfo } from "@baton/core";
import { afterEach, describe, expect, it } from "vitest";
import { graphAgents, inside } from "../src/graph-agents.js";
import {
  buildProjectGraph,
  fold,
  graphProjects,
  isGraphProject,
  key,
} from "../src/project-graph.js";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const cache = process.env.KEEGAN_CACHE;
afterEach(() => {
  if (cache === undefined) delete process.env.KEEGAN_CACHE;
  else process.env.KEEGAN_CACHE = cache;
});

function project() {
  const root = temp("baton-graph-");
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  mkdirSync(join(root, "node_modules", "x"), { recursive: true });
  mkdirSync(join(root, "empty-build", "dist"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "lib", "b.ts"), "import { a } from '../a';\n");
  writeFileSync(join(root, "node_modules", "x", "index.js"), "");
  writeFileSync(join(root, "README.md"), "# p\n");
  return root;
}

function registry(projectRoot: string, vault?: string) {
  const home = temp("baton-agentlink-");
  mkdirSync(join(home, "services"));
  writeFileSync(
    join(home, "services", "keegan.json"),
    JSON.stringify({
      version: 1,
      name: "keegan",
      pid: null,
      info: { vault: vault ?? null, projects: [{ name: "proj", root: projectRoot }] },
    }),
  );
  return home;
}

describe("buildProjectGraph", () => {
  it("draws folders and files without Keegan, skipping dependencies and empty folders", () => {
    const root = project();
    const graph = buildProjectGraph(root, "proj", temp("baton-agentlink-"));
    expect(graph.keegan).toEqual({ graph: false, notes: false });
    const paths = graph.nodes.map((n) => `${n.kind}:${n.path}`).sort();
    expect(paths).toEqual([
      "file:README.md",
      "file:src/a.ts",
      "file:src/lib/b.ts",
      "folder:",
      "folder:src",
      "folder:src/lib",
    ]);
    expect(graph.links).toEqual([]);
  });

  it("adds Keegan's symbols, folds its edges into file links, and hangs notes on folders", () => {
    const root = project();
    const vault = temp("baton-vault-");
    mkdirSync(join(vault, "Projects", "proj", "Parts", "src", "lib"), { recursive: true });
    writeFileSync(join(vault, "Projects", "proj", "Parts", "src", "Component.md"), "# src\n");
    writeFileSync(
      join(vault, "Projects", "proj", "Parts", "src", "lib", "Component.md"),
      "# lib\n",
    );
    process.env.KEEGAN_CACHE = temp("baton-keegan-");
    mkdirSync(join(process.env.KEEGAN_CACHE, "proj"));
    writeFileSync(
      join(process.env.KEEGAN_CACHE, "proj", "graph.json"),
      JSON.stringify({
        nodes: [
          { id: "a", label: "a.ts", source_file: "src/a.ts", source_location: "L1" },
          { id: "b", label: "b.ts", source_file: "src/lib/b.ts", source_location: "L1" },
          { id: "b_f", label: "f()", source_file: "src/lib/b.ts", source_location: "L3" },
          { id: "gone", label: "x", source_file: "node_modules/x/index.js", source_location: "L1" },
        ],
        links: [
          { source: "b", target: "a", relation: "imports_from" },
          { source: "b_f", target: "a", relation: "calls" },
          { source: "b_f", target: "a", relation: "calls" },
          { source: "b", target: "b_f", relation: "contains" },
          { source: "gone", target: "a", relation: "imports" },
        ],
      }),
    );
    const graph = buildProjectGraph(root, "proj", registry(root, vault));
    expect(graph.keegan).toEqual({ graph: true, notes: true });
    expect(graph.nodes.filter((n) => n.kind === "symbol")).toEqual([
      expect.objectContaining({ label: "f()", parent: "f:src/lib/b.ts" }),
    ]);
    expect(
      graph.nodes
        .filter((n) => n.kind === "note")
        .map((n) => n.parent)
        .sort(),
    ).toEqual(["d:src", "d:src/lib"]);
    expect(graph.links).toEqual([
      { source: "f:src/lib/b.ts", target: "f:src/a.ts", kind: "imports", weight: 1 },
      { source: "f:src/lib/b.ts", target: "f:src/a.ts", kind: "calls", weight: 2 },
    ]);
  });
});

describe("graphProjects", () => {
  it("offers session folders and Keegan projects once each, and nothing else", () => {
    const root = project();
    const session = { sessionId: "s1", projectPath: root, projectName: "p" } as SessionInfo;
    const projects = graphProjects(
      [{ ...session, lastActivity: "2026-12-16T00:00:00Z" }],
      registry(root),
    );
    expect(projects.projects).toEqual([{ name: "p", root, keegan: true }]);
    expect(isGraphProject(root, projects)).toBe(true);
    expect(isGraphProject(tmpdir(), projects)).toBe(false);
  });

  it("compares project keys and relative file folds case-insensitively on darwin and win32 only", () => {
    expect(key("/Users/Dev/App/", "darwin")).toBe(key("/users/dev/app", "darwin"));
    expect(key("/Users/Dev/App/", "linux")).not.toBe(key("/users/dev/app", "linux"));
    expect(key("C:\\Users\\Dev\\App\\", "win32")).toBe(key("c:/users/dev/app", "win32"));
    expect(fold("Src/App.ts", "darwin")).toBe("src/app.ts");
    expect(fold("Src/App.ts", "win32")).toBe("src/app.ts");
    expect(fold("Src/App.ts", "linux")).toBe("Src/App.ts");
    expect(
      isGraphProject(
        "/users/dev/app",
        { projects: [{ name: "app", root: "/Users/Dev/App", keegan: true }] },
        "darwin",
      ),
    ).toBe(true);
    expect(
      isGraphProject(
        "/users/dev/app",
        { projects: [{ name: "app", root: "/Users/Dev/App", keegan: true }] },
        "linux",
      ),
    ).toBe(false);
  });
});

describe("graphAgents", () => {
  const root = join(tmpdir(), "proj");
  const call = (toolName: string, file: string, ts: string): BatonEvent => ({
    id: `${toolName}${file}`,
    agent: "claude-code",
    sessionId: "s1",
    projectPath: root,
    ts,
    seq: 1,
    kind: "tool_call",
    text: toolName,
    meta: { toolName, toolUseId: "t", input: { file_path: join(root, file) } },
  });

  it("maps paths inside the project only", () => {
    expect(inside(root, join(root, "src", "a.ts"))).toBe("src/a.ts");
    expect(inside(root, join(tmpdir(), "other", "a.ts"))).toBeUndefined();
    expect(inside("/Users/Dev/proj", "/users/dev/proj/src/a.ts", "darwin")).toBe("src/a.ts");
    expect(inside("/Users/Dev/proj", "/users/dev/proj/src/a.ts", "linux")).toBeUndefined();
    expect(inside("C:\\Users\\Dev\\proj", "c:\\users\\dev\\proj\\src\\a.ts", "win32")).toBe(
      "src/a.ts",
    );
  });

  it("turns Santaro claims into visits and intents, and recent sessions into crawls", () => {
    const now = Date.parse("2026-12-16T12:00:00Z");
    const sessions = [
      {
        sessionId: "s1",
        agent: "claude-code",
        projectPath: root,
        projectName: "proj",
        lastActivity: "2026-12-16T11:59:00Z",
      },
      {
        sessionId: "old",
        agent: "codex",
        projectPath: root,
        projectName: "proj",
        lastActivity: "2026-12-15T11:59:00Z",
      },
      {
        sessionId: "santaro:t1",
        agent: "claude-code",
        projectPath: root,
        projectName: "proj",
        lastActivity: "2026-12-16T11:59:00Z",
        santaro: { role: "subagent", title: "Fix it" },
      },
    ] as SessionInfo[];
    const history = (id: string) =>
      id === "s1"
        ? [
            call("Read", "src/a.ts", "2026-12-16T11:58:00Z"),
            call("Edit", "src/b.ts", "2026-12-16T11:59:00Z"),
          ]
        : id === "old"
          ? [call("Read", "src/a.ts", "2026-12-15T11:58:00Z")]
          : [];
    const claims = {
      now: now / 1000,
      claims: [
        {
          task_id: "t1",
          path: `${root}/src`,
          mode: "read" as const,
          isolated: true,
          granted: 0,
          expires: 1,
        },
        {
          task_id: "t1",
          path: `${root}/src/c.ts`,
          mode: "intent" as const,
          isolated: true,
          granted: 0,
          expires: 1,
        },
        {
          task_id: "t2",
          path: join(tmpdir(), "elsewhere"),
          mode: "write" as const,
          isolated: false,
          granted: 0,
          expires: 1,
        },
      ],
      events: [],
    };
    const { agents } = graphAgents(root, sessions, history, claims, now);
    expect(agents).toEqual([
      {
        id: "santaro:t1",
        label: "Fix it",
        agent: "claude-code",
        source: "santaro",
        visits: ["src"],
        intends: ["src/c.ts"],
        isolated: true,
      },
      expect.objectContaining({
        id: "s1",
        source: "session",
        visits: ["src/a.ts", "src/b.ts"],
        intends: ["src/b.ts"],
      }),
    ]);
  });
});
