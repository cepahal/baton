import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loopbackEndpoint, readService, writeService } from "../src/agentlink.js";
import { registerBaton } from "../src/baton-service.js";
import { santaroServer } from "../src/delegation.js";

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
    expect(entry?.info?.mcpAppHtml).toBe(mcpApp);
    expect(entry?.info?.viewer).toBe("http://127.0.0.1:7777/");
    unregister();
    expect(readService("baton", dir)?.http).toBeNull();
    expect(readService("baton", dir)?.launch).toBeTruthy();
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
