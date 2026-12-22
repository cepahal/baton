import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loopbackEndpoint, readService, writeService } from "../src/agentlink.js";
import { registerBaton, resolveDesktopLauncher } from "../src/baton-service.js";
import { santaroServer } from "../src/santaro-server.js";

const home = () => mkdtempSync(join(tmpdir(), "baton-agentlink-"));

describe("agentlink registry", () => {
  it("round-trips an entry and ignores other format versions", () => {
    const dir = home();
    writeService({ name: "keegan", info: { vault: "/v" } }, dir);
    expect(readService("keegan", dir)?.info).toEqual({ vault: "/v" });
    writeFileSync(
      join(dir, "services", "keegan.json"),
      JSON.stringify({ version: 2, name: "keegan" }),
    );
    expect(readService("keegan", dir)).toBeUndefined();
    expect(readService("missing", dir)).toBeUndefined();
  });

  it("only trusts loopback endpoints", () => {
    const at = (url: string) =>
      loopbackEndpoint({ version: 1, name: "x", http: { url, token: "t" }, info: {} });
    expect(at("http://127.0.0.1:5/")).toEqual({ url: "http://127.0.0.1:5", token: "t" });
    expect(at("http://example.com:5")).toBeUndefined();
  });

  it("registers Baton and clears its live endpoint on shutdown", () => {
    const dir = home();
    const mcpApp = join(dir, "mcp-app.html");
    writeFileSync(mcpApp, "<html />");
    const unregister = registerBaton("http://127.0.0.1:7777", dir, {
      BATON_MCP_APP_HTML: mcpApp,
    });
    const entry = readService("baton", dir);
    expect(entry?.http?.url).toBe("http://127.0.0.1:7777");
    expect(entry?.launch?.args.at(-1)).toBe("start");
    expect(entry?.desktop).toBeUndefined();
    expect(entry?.info?.mcpAppHtml).toBe(mcpApp);
    expect(entry?.info?.viewer).toBe("http://127.0.0.1:7777/");
    unregister();
    expect(readService("baton", dir)?.http).toBeNull();
    expect(readService("baton", dir)?.launch).toBeTruthy();
  });

  it("includes an optional desktop launcher when BATON_DESKTOP_APP or the packaged binary exists", () => {
    const dir = home();
    const appBundle = join(dir, "Baton.app");
    const macBinary = join(appBundle, "Contents", "MacOS", "Baton");
    mkdirSync(join(appBundle, "Contents", "MacOS"), { recursive: true });
    writeFileSync(macBinary, "");

    const unregister = registerBaton("http://127.0.0.1:7777", dir, {
      BATON_DESKTOP_APP: appBundle,
    });
    expect(readService("baton", dir)?.desktop).toEqual({ command: macBinary, args: [] });
    unregister();
    expect(readService("baton", dir)?.desktop).toEqual({ command: macBinary, args: [] });

    const packagedWin = join(dir, "win", "Baton.exe");
    const winDist = join(dir, "win", "packages", "daemon", "dist");
    mkdirSync(winDist, { recursive: true });
    writeFileSync(packagedWin, "");
    expect(resolveDesktopLauncher({}, "win32", winDist)).toEqual({
      command: packagedWin,
      args: [],
    });

    const macPkgDist = join(
      dir,
      "mac",
      "Baton.app",
      "Contents",
      "Resources",
      "packages",
      "daemon",
      "dist",
    );
    const macPkgBin = join(dir, "mac", "Baton.app", "Contents", "MacOS", "Baton");
    mkdirSync(macPkgDist, { recursive: true });
    mkdirSync(join(dir, "mac", "Baton.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(macPkgBin, "");
    expect(resolveDesktopLauncher({}, "darwin", macPkgDist)).toEqual({
      command: macPkgBin,
      args: [],
    });
  });

  it("finds Santaro from SANTARO_BINARY or its registry entry", () => {
    const dir = home();
    const exe = join(dir, "santaro-router");
    writeFileSync(exe, "");
    expect(santaroServer({}, dir)).toBeUndefined();
    writeService({ name: "santaro", mcp: { command: exe, args: [], env: { A: "1" } } }, dir);
    expect(santaroServer({}, dir)).toEqual({ command: exe, args: [], env: { A: "1" } });
    expect(santaroServer({ SANTARO_BINARY: exe, SANTARO_CONFIG: "/c.toml" }, dir)).toEqual({
      command: exe,
      args: [],
      env: { SANTARO_CONFIG: "/c.toml" },
    });
    expect(santaroServer({ SANTARO_BINARY: join(dir, "gone") }, dir)).toBeUndefined();
  });
});
