import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatonEvent } from "@baton/core";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeService } from "../src/agentlink.js";
import { MemoryEventLog } from "../src/event-log.js";
import { Hub } from "../src/hub.js";
import { LocalSessions } from "../src/local-sessions.js";
import type { ExecFile } from "../src/open-url.js";
import { registerRevealRoute, revealCommand, revealPath } from "../src/reveal-path.js";
import { createServer } from "../src/server.js";
import { silent } from "./helpers.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeCatalog(projectRoot: string) {
  const hub = new Hub({
    log: new MemoryEventLog({ maxBytes: 1024 * 1024 }),
    activeWindowMs: 100_000,
    logger: silent,
  });
  const catalog = new LocalSessions(silent, hub);
  const event: BatonEvent = {
    id: "reveal-e1",
    agent: "claude-code",
    sessionId: "reveal-s1",
    projectPath: projectRoot,
    ts: new Date().toISOString(),
    seq: 1,
    kind: "prompt",
    text: "hello",
  };
  catalog.observe([event]);
  return { hub, catalog };
}

describe("revealCommand", () => {
  it("builds Finder commands on macOS", () => {
    expect(revealCommand("/Users/dev/app/src/index.ts", "file", "darwin")).toEqual({
      file: "open",
      args: ["-R", "/Users/dev/app/src/index.ts"],
    });
    expect(revealCommand("/Users/dev/app/src", "dir", "darwin")).toEqual({
      file: "open",
      args: ["/Users/dev/app/src"],
    });
  });

  it("builds Explorer commands on Windows", () => {
    expect(revealCommand("C:\\Users\\dev\\app\\file.ts", "file", "win32")).toEqual({
      file: "explorer.exe",
      args: ["/select,C:\\Users\\dev\\app\\file.ts"],
    });
    expect(revealCommand("C:\\Users\\dev\\app", "dir", "win32")).toEqual({
      file: "explorer.exe",
      args: ["C:\\Users\\dev\\app"],
    });
  });

  it("builds xdg-open commands on Linux", () => {
    expect(revealCommand("/home/dev/app/src/index.ts", "file", "linux")).toEqual({
      file: "xdg-open",
      args: ["/home/dev/app/src"],
    });
    expect(revealCommand("/home/dev/app/src", "dir", "linux")).toEqual({
      file: "xdg-open",
      args: ["/home/dev/app/src"],
    });
  });
});

describe("POST /local/reveal", () => {
  it("rejects non-loopback, forwarded, invalid, missing, and out-of-project requests", async () => {
    const project = makeTemp("baton-reveal-proj-");
    const outside = makeTemp("baton-reveal-out-");
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "nope");
    const { hub, catalog } = makeCatalog(project);
    const app = await createServer(hub, silent, { localSessions: catalog });
    const headers = { host: "127.0.0.1" };
    try {
      const nonLoopback = await app.inject({
        method: "POST",
        url: "/local/reveal",
        headers,
        remoteAddress: "10.0.0.9",
        payload: { path: project },
      });
      expect(nonLoopback.statusCode).toBe(404);

      const forwarded = await app.inject({
        method: "POST",
        url: "/local/reveal",
        headers: { ...headers, "x-forwarded-for": "203.0.113.1" },
        payload: { path: project },
      });
      expect(forwarded.statusCode).toBe(404);

      const badBody = await app.inject({
        method: "POST",
        url: "/local/reveal",
        headers,
        payload: { path: "" },
      });
      expect(badBody.statusCode).toBe(400);

      const outOfProject = await app.inject({
        method: "POST",
        url: "/local/reveal",
        headers,
        payload: { path: outsideFile },
      });
      expect(outOfProject.statusCode).toBe(403);

      const missing = await app.inject({
        method: "POST",
        url: "/local/reveal",
        headers,
        payload: { path: join(project, "missing.ts") },
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
      await catalog.close();
    }
  });

  it("reveals existing files and folders inside session or Keegan projects", async () => {
    const project = makeTemp("baton-reveal-proj-");
    const keeganRoot = makeTemp("baton-reveal-keegan-");
    const home = makeTemp("baton-reveal-home-");
    mkdirSync(join(project, "src"), { recursive: true });
    const file = join(project, "src", "index.ts");
    writeFileSync(file, "export const x = 1;\n");
    writeService(
      { name: "keegan", info: { projects: [{ name: "kproj", root: keeganRoot }] } },
      home,
    );

    const exec = vi.fn<ExecFile>((_file, _args, _opts, cb) => {
      cb(null);
    });
    const { catalog } = makeCatalog(project);
    const app = Fastify();
    registerRevealRoute(app, catalog, { home, platform: process.platform, execFile: exec });
    const headers = { host: "127.0.0.1" };
    try {
      const fileRes = await app.inject({
        method: "POST",
        url: "/local/reveal",
        headers,
        payload: { path: file },
      });
      const expectedFileCmd = revealCommand(realpathSync(file), "file", process.platform);
      expect(fileRes.statusCode).toBe(200);
      expect(fileRes.json()).toEqual({ ok: true });
      expect(exec).toHaveBeenCalledWith(
        expectedFileCmd.file,
        expectedFileCmd.args,
        expect.objectContaining({ windowsHide: true }),
        expect.any(Function),
      );

      const dirRes = await app.inject({
        method: "POST",
        url: "/local/reveal",
        headers,
        payload: { path: keeganRoot },
      });
      const expectedDirCmd = revealCommand(realpathSync(keeganRoot), "dir", process.platform);
      expect(dirRes.statusCode).toBe(200);
      expect(exec).toHaveBeenLastCalledWith(
        expectedDirCmd.file,
        expectedDirCmd.args,
        expect.objectContaining({ windowsHide: true }),
        expect.any(Function),
      );
    } finally {
      await app.close();
      await catalog.close();
    }
  });
});

describe("revealPath exit codes", () => {
  const run = (error: Error | null): ExecFile =>
    ((_file: string, _args: unknown, _options: unknown, callback: (e: Error | null) => void) => {
      callback(error);
      return {} as never;
    }) as unknown as ExecFile;
  const exitCode1 = Object.assign(new Error("Command failed"), { code: 1 });

  it("counts explorer.exe's exit code 1 as success on Windows", async () => {
    await expect(
      revealPath("C:\\p\\f.txt", "file", { platform: "win32", execFile: run(exitCode1) }),
    ).resolves.toBe(true);
  });

  it("still reports a failure to start explorer.exe", async () => {
    const spawnError = Object.assign(new Error("spawn explorer.exe ENOENT"), { code: "ENOENT" });
    await expect(
      revealPath("C:\\p", "dir", { platform: "win32", execFile: run(spawnError) }),
    ).resolves.toBe(false);
  });

  it("treats a non-zero exit from open or xdg-open as failure", async () => {
    await expect(
      revealPath("/p", "dir", { platform: "darwin", execFile: run(exitCode1) }),
    ).resolves.toBe(false);
    await expect(
      revealPath("/p", "dir", { platform: "linux", execFile: run(exitCode1) }),
    ).resolves.toBe(false);
  });
});
