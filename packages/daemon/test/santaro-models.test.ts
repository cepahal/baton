import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { querySantaroModels, refreshSantaroModels } from "../src/santaro-models.js";
import { listed } from "./santaro-listing.js";

let dir: string;
const router = { command: process.execPath, args: [], env: {} };
const reply = (body: string) =>
  writeFileSync(join(dir, "models"), `process.stdout.write(${JSON.stringify(body)});`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "baton-santaro-models-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("Santaro's model list", () => {
  it("is read from `santaro-router models`", async () => {
    const listing = listed({ agy: true, ollama: ["tiny:4b"] });
    reply(JSON.stringify(listing));
    expect(await querySantaroModels(router, process.env, dir)).toEqual(listing);
  });

  it("is refused when the router answers with something else", async () => {
    reply("not a list");
    await expect(querySantaroModels(router, process.env, dir)).rejects.toThrow("not a model list");
  });

  it("says Santaro is missing instead of falling back to another source", async () => {
    const models = await refreshSantaroModels({ SANTARO_BINARY: join(dir, "gone") });
    expect(models.agents).toEqual([]);
    expect(models.error).toContain("Santaro is not installed");
  });
});
