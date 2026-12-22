import { DEFAULT_DELEGATION_ORDER, DelegationOrder, type DelegationPicks } from "@baton/core";
import { isDirectLoopback } from "./auth.js";
import type { BatonApp } from "./handoff-routes.js";
import { loadVersioned, saveVersioned, type VersionedSpec } from "./versioned-file.js";

const SPEC: VersionedSpec<DelegationOrder> = {
  what: "delegation order",
  version: 2,
  migrations: [
    (data) => data,
    (data) =>
      Array.isArray(data)
        ? data.map((id) =>
            typeof id === "string" ? id.replace(/^opencode:ollama\//, "ollama:") : id,
          )
        : data,
  ],
  parse(data) {
    const parsed = DelegationOrder.safeParse(data);
    return parsed.success ? { value: parsed.data, dropped: 0 } : undefined;
  },
};

export function registerDelegationOrder(
  app: BatonApp,
  file: string | undefined,
  selected: () => string[],
  picks: () => DelegationPicks | undefined = () => undefined,
): () => DelegationOrder {
  let order: DelegationOrder = DEFAULT_DELEGATION_ORDER;
  let writes = Promise.resolve();

  app.addHook("onReady", async () => {
    if (file) order = (await loadVersioned(file, SPEC, app.log)) ?? order;
  });

  app.get("/local/delegation-order", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    return reply
      .header("X-Baton-Composer", "1")
      .header("cache-control", "no-store")
      .send({ version: 1, order, picks: picks() });
  });

  app.put("/local/delegation-order", async (req, reply) => {
    if (!isDirectLoopback(req)) return reply.code(404).send();
    const parsed = DelegationOrder.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid delegation order." });
    const next = parsed.data;
    const write = writes.then(async () => {
      const selectedIds = selected();
      if (
        next.some(
          (id) => id !== "ollama:qwen3.5:4b" && !order.includes(id) && !selectedIds.includes(id),
        )
      )
        return false;
      if (file) await saveVersioned(file, SPEC.version, next);
      order = next;
      return true;
    });
    writes = write.then(
      () => undefined,
      () => undefined,
    );
    if (!(await write)) return reply.code(400).send({ error: "Choose a selected agent model." });
    return reply.header("cache-control", "no-store").send({ version: 1, order: next });
  });

  return () => order;
}
