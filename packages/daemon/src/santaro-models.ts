import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { z } from "zod";
import type { AgentCommand } from "./agentlink.js";
import { routerBinary } from "./delegation-flow.js";
import { santaroServer } from "./santaro-server.js";

const RouterBackend = z.enum(["claude", "codex", "agy", "ollama"]);

const Listing = z.object({
  version: z.literal(1),
  agents: z.array(
    z.object({
      backend: RouterBackend,
      model: z.string().min(1).max(200).optional(),
      label: z.string().min(1),
      efforts: z.array(z.string().min(1).max(32)).min(1),
    }),
  ),
  problems: z.array(z.object({ backend: RouterBackend, error: z.string() })),
});

export type SantaroModels = z.infer<typeof Listing> & { error?: string };

const FRESH_MS = 60_000;
const RETRY_MS = 5 * 60_000;
const TIMEOUT_MS = 30_000;
const PENDING = "Baton is still asking Santaro which models are available.";
const MISSING =
  "Santaro is not installed or has not registered yet. Start Santaro once, or set SANTARO_BINARY.";

let cache: { key: string; at: number; models: SantaroModels } | undefined;
let inFlight: { key: string; done: Promise<SantaroModels> } | undefined;

function failed(error: string): SantaroModels {
  return { version: 1, agents: [], problems: [], error };
}

export function querySantaroModels(
  server: AgentCommand,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): Promise<SantaroModels> {
  const binary = routerBinary(server);
  return new Promise((accept, reject) => {
    const child = execFile(
      binary,
      ["models"],
      {
        ...(cwd ? { cwd } : {}),
        env: { ...env, ...server.env },
        windowsHide: true,
        timeout: TIMEOUT_MS,
        encoding: "utf8",
        maxBuffer: 1_000_000,
      },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(stderr.trim().slice(-300) || error.message));
        try {
          accept(Listing.parse(JSON.parse(stdout)));
        } catch {
          reject(new Error("its reply was not a model list"));
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

function cacheKey(env: NodeJS.ProcessEnv): string {
  const server = santaroServer(env);
  if (!server) return "missing";
  try {
    const binary = statSync(routerBinary(server));
    return JSON.stringify([server, binary.mtimeMs, binary.size]);
  } catch {
    return JSON.stringify([server]);
  }
}

async function load(env: NodeJS.ProcessEnv): Promise<SantaroModels> {
  const server = santaroServer(env);
  if (!server) return failed(MISSING);
  try {
    return await querySantaroModels(server, env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failed(
      `Santaro could not list its models: ${reason}. Rebuild Santaro so that it has \`santaro-router models\`.`,
    );
  }
}

export function refreshSantaroModels(env: NodeJS.ProcessEnv = process.env): Promise<SantaroModels> {
  const key = cacheKey(env);
  if (inFlight?.key === key) return inFlight.done;
  const done = load(env).then((models) => {
    cache = { key, at: Date.now(), models };
    inFlight = undefined;
    return models;
  });
  inFlight = { key, done };
  return done;
}

export function santaroModels(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): SantaroModels {
  const key = cacheKey(env);
  const known = cache?.key === key ? cache : undefined;
  if (!known || now - known.at >= (known.models.error ? RETRY_MS : FRESH_MS)) {
    void refreshSantaroModels(env);
  }
  return known?.models ?? failed(PENDING);
}

export async function ensureSantaroModels(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (cache?.key !== cacheKey(env)) await refreshSantaroModels(env);
}
