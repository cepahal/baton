import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DELEGATION_ORDER } from "@baton/core";
import fastify from "fastify";
import { expect, it } from "vitest";
import { registerDelegationOrder } from "../src/delegation-order-store.js";
import { silent } from "./helpers.js";

it("validates local updates and loads the versioned order after restarting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baton-delegation-order-"));
  const file = join(dir, "delegation-order.json");
  const url = "/local/delegation-order";
  const claude = "claude-code:haiku";
  const [codex, agy] = DEFAULT_DELEGATION_ORDER;
  const before = fastify({ loggerInstance: silent });
  const after = fastify({ loggerInstance: silent });
  const current = registerDelegationOrder(before, file, () => [claude, codex]);
  try {
    const first = await before.inject({ url });
    expect(first.headers["x-baton-composer"]).toBe("1");
    expect(first.json()).toEqual({
      version: 1,
      order: [codex, agy],
    });
    expect(
      (await before.inject({ method: "PUT", url, payload: [claude, claude] })).statusCode,
    ).toBe(400);
    expect(
      (await before.inject({ method: "PUT", url, payload: ["unselected", agy] })).statusCode,
    ).toBe(400);
    expect((await before.inject({ url, remoteAddress: "192.0.2.1" })).statusCode).toBe(404);
    const saved = await before.inject({ method: "PUT", url, payload: [claude, agy] });
    expect(saved.statusCode).toBe(200);
    expect(current()).toEqual([claude, agy]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      data: [claude, agy],
    });

    const local = ["ollama:qwen3.5:4b"];
    const expanded = [codex, ...local, agy];
    expect((await before.inject({ method: "PUT", url, payload: expanded })).statusCode).toBe(200);
    expect((await before.inject({ url })).json().order).toEqual(expanded);
    expect(JSON.parse(await readFile(file, "utf8")).data).toEqual(expanded);
    expect((await before.inject({ method: "PUT", url, payload: local })).statusCode).toBe(200);
    expect(current()).toEqual(local);
    await before.close();
    registerDelegationOrder(after, file, () => [claude, codex]);
    expect((await after.inject({ url })).json()).toEqual({ version: 1, order: local });
  } finally {
    await Promise.all([before.close(), after.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});
