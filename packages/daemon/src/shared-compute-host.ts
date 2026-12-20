import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import { z } from "zod";
import { isDirectLoopback } from "./auth.js";
import type { BatonApp } from "./handoff-routes.js";
import type { LocalSessions } from "./local-sessions.js";
import { RemoteCompute, type RemoteComputeOptions } from "./remote-compute.js";
import { loadVersioned, saveVersioned, type VersionedSpec } from "./versioned-file.js";

/**
 * Shared compute, switched on and configured from the app. `baton start
 * --remote` (or BATON_REMOTE=1) still forces it on; otherwise the saved
 * setting decides. Off means no Tailscale listener and no RemoteCompute.
 */
export const SharedComputeSettings = z.object({
  enabled: z.boolean().default(false),
  /**
   * admin: this machine owns the workspace folder; followers pull from it.
   * follower: pull from the paired machine `admin`.
   * mounted: every machine mounts the same SMB share at `root` (legacy).
   */
  mode: z.enum(["admin", "follower", "mounted"]).default("admin"),
  root: z.string().max(4096).optional(),
  admin: z.string().max(128).optional(),
  workspaceId: z.string().max(256).optional(),
  /** `remote:<backend>` → openness, gating non-open models on busy machines. */
  classifications: z.record(z.string().max(256), z.enum(["open", "non-open"])).default({}),
});
export type SharedComputeSettings = z.infer<typeof SharedComputeSettings>;

export const SHARED_COMPUTE_FILE: VersionedSpec<SharedComputeSettings> = {
  what: "shared compute settings",
  version: 1,
  // Version 0 never existed on disk; a bare object is read as-is.
  migrations: [(data) => data],
  parse(data) {
    const parsed = SharedComputeSettings.safeParse(data);
    return parsed.success ? { value: parsed.data, dropped: 0 } : undefined;
  },
};

/** Settings → the env RemoteCompute reads. Values from the real env win for the legacy path. */
export function sharedComputeEnv(
  settings: SharedComputeSettings,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (settings.mode === "admin" && settings.root) {
    env.BATON_WORKSPACE_ROLE = "admin";
    env.BATON_SHARED_WORKSPACE_ROOT = settings.root;
  } else if (settings.mode === "follower" && settings.admin) {
    env.BATON_WORKSPACE_ADMIN = settings.admin;
    delete env.BATON_SHARED_WORKSPACE_ROOT;
  } else if (settings.mode === "mounted" && settings.root) {
    env.BATON_SHARED_WORKSPACE_ROOT = settings.root;
    if (settings.workspaceId) env.BATON_SHARED_WORKSPACE_ID = settings.workspaceId;
  }
  if (Object.keys(settings.classifications).length)
    env.BATON_MODEL_CLASSIFICATIONS = JSON.stringify({
      ...safeJson(base.BATON_MODEL_CLASSIFICATIONS),
      ...settings.classifications,
    });
  return env;
}

function safeJson(text: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text ?? "{}");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class SharedComputeHost {
  #settings: SharedComputeSettings = SharedComputeSettings.parse({});
  #current: { compute: RemoteCompute; app: FastifyInstance } | undefined;
  #chain: Promise<unknown> = Promise.resolve();
  readonly #file: string;

  constructor(
    readonly stateDir: string,
    readonly sessions: LocalSessions,
    readonly logger: Logger,
    /** `--remote` / BATON_REMOTE=1: on regardless of the saved setting. */
    readonly forced: boolean,
    readonly options: RemoteComputeOptions = {},
    readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.#file = join(stateDir, "shared-compute.json");
  }

  get compute(): RemoteCompute | undefined {
    return this.#current?.compute;
  }

  async start() {
    this.#settings =
      (await loadVersioned(this.#file, SHARED_COMPUTE_FILE, this.logger)) ?? this.#settings;
    if (this.forced || this.#settings.enabled) await this.#enable();
  }

  async close() {
    await this.#chain;
    await this.#disable();
  }

  async #enable() {
    if (this.#current) return;
    const compute = await RemoteCompute.create(
      this.stateDir,
      this.sessions,
      this.logger,
      sharedComputeEnv(this.#settings, this.env),
      this.options,
    );
    if (!compute) return;
    const app = Fastify({ logger: false, bodyLimit: 1_000_000 });
    compute.registerLocalRoutes(app as unknown as BatonApp);
    await app.ready();
    await compute.start();
    this.#current = { compute, app };
  }

  async #disable() {
    const current = this.#current;
    this.#current = undefined;
    if (!current) return;
    await current.compute.close();
    await current.app.close();
  }

  #apply(next: SharedComputeSettings) {
    const run = this.#chain.then(async () => {
      this.#settings = next;
      await saveVersioned(this.#file, SHARED_COMPUTE_FILE.version, next);
      // Restart so a new mode, folder or admin takes effect.
      await this.#disable();
      if (this.forced || next.enabled) await this.#enable();
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }

  registerLocalRoutes(app: BatonApp) {
    app.get("/local/remote/settings", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      return reply
        .header("cache-control", "no-store")
        .send({ settings: this.#settings, forced: this.forced, running: Boolean(this.#current) });
    });
    app.put("/local/remote/settings", async (req, reply) => {
      if (!isDirectLoopback(req)) return reply.code(404).send();
      const input = SharedComputeSettings.safeParse(req.body);
      if (!input.success)
        return reply.code(400).send({ error: "Invalid shared compute settings." });
      const next = input.data;
      // Pairing works before a workspace is chosen, so neither folder nor admin is required yet.
      try {
        await this.#apply(next);
      } catch (error) {
        return reply.code(500).send({
          error: error instanceof Error ? error.message : "Could not save the settings.",
        });
      }
      return reply.send({
        settings: this.#settings,
        forced: this.forced,
        running: Boolean(this.#current),
      });
    });
    const forward = async (
      req: { method: string; url: string; body: unknown; ip: string },
      reply: { code(n: number): { send(b?: unknown): unknown }; type(t: string): unknown },
    ) => {
      const current = this.#current;
      if (!current) {
        if (req.method === "GET" && req.url.split("?")[0] === "/local/remote")
          return reply.code(200).send({ enabled: false });
        return reply.code(409).send({ error: "Shared compute is off. Turn it on first." });
      }
      const response = await current.app.inject({
        method: req.method as "GET",
        url: req.url,
        remoteAddress: "127.0.0.1",
        headers: {
          host: "127.0.0.1",
          ...(req.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(req.body !== undefined ? { payload: JSON.stringify(req.body) } : {}),
      });
      reply.type(String(response.headers["content-type"] ?? "application/json"));
      return reply.code(response.statusCode).send(response.payload || undefined);
    };
    for (const url of ["/local/remote", "/local/remote/*"]) {
      app.route({
        method: ["GET", "POST", "PUT", "DELETE"],
        url,
        handler: async (req, reply) => {
          if (!isDirectLoopback(req)) return reply.code(404).send();
          return forward(req, reply);
        },
      });
    }
  }
}
