import { execFile } from "node:child_process";
import { z } from "zod";

const OllamaTagsResponse = z.object({
  models: z.array(
    z.object({
      name: z.string().min(1),
    }),
  ),
});

const OpenAIModelsResponse = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
    }),
  ),
});

export const LocalModelEndpoint = z.object({
  name: z.string().min(1).max(64),
  kind: z.enum(["ollama", "openai"]).default("openai"),
  url: z.url(),
});
export type LocalModelEndpoint = z.infer<typeof LocalModelEndpoint>;

const LocalModelEndpointsEnv = z.array(LocalModelEndpoint);

export type DiscoveredLocalModel = {
  id: string;
  source: string;
};

/** Allow namespaced models such as `hf.co/org/model:Q4_K_M` and `user/model:tag`. */
export function isValidLocalModelName(name: string): boolean {
  return /^[\w.][\w./:-]*$/.test(name) && !name.includes("..");
}

/** Normalizes OLLAMA_HOST to an HTTP `/api/tags` endpoint URL. */
export function ollamaTagsUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OLLAMA_HOST?.trim();
  if (!raw) return "http://127.0.0.1:11434/api/tags";
  let withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  if (/^http:\/\/:\d+/i.test(withScheme)) {
    withScheme = withScheme.replace(/^http:\/\//i, "http://127.0.0.1");
  }
  try {
    const parsed = new URL(withScheme);
    if (parsed.hostname === "0.0.0.0") parsed.hostname = "127.0.0.1";
    if (parsed.hostname === "[::]" || parsed.hostname === "::") parsed.hostname = "::1";
    if (!parsed.port) parsed.port = "11434";
    parsed.pathname = "/api/tags";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "http://127.0.0.1:11434/api/tags";
  }
}

export function defaultLocalModelEndpoints(
  env: NodeJS.ProcessEnv = process.env,
): LocalModelEndpoint[] {
  return [
    { name: "ollama", kind: "ollama", url: ollamaTagsUrl(env) },
    { name: "lm-studio", kind: "openai", url: "http://127.0.0.1:1234/v1/models" },
    { name: "llama-cpp", kind: "openai", url: "http://127.0.0.1:8080/v1/models" },
    { name: "vllm", kind: "openai", url: "http://127.0.0.1:8000/v1/models" },
    { name: "jan", kind: "openai", url: "http://127.0.0.1:1337/v1/models" },
  ];
}

export function parseLocalModelEndpoints(
  env: NodeJS.ProcessEnv = process.env,
): LocalModelEndpoint[] {
  const raw = env.BATON_LOCAL_MODEL_ENDPOINTS?.trim();
  if (!raw) return defaultLocalModelEndpoints(env);
  try {
    const parsed = LocalModelEndpointsEnv.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : defaultLocalModelEndpoints(env);
  } catch {
    return defaultLocalModelEndpoints(env);
  }
}

/** Parses `ollama list` stdout lines, skipping the header row. */
export function parseOllamaList(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter(isValidLocalModelName);
}

function defaultRunOllamaList(binary: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ["list"],
      { encoding: "utf8", timeout: 2500, windowsHide: true, env },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

async function queryEndpoint(
  endpoint: LocalModelEndpoint,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: boolean; models: DiscoveredLocalModel[] }> {
  try {
    const response = await fetchFn(endpoint.url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return { ok: false, models: [] };
    const body: unknown = await response.json();
    if (endpoint.kind === "ollama") {
      const parsed = OllamaTagsResponse.safeParse(body);
      if (!parsed.success) return { ok: false, models: [] };
      const models = parsed.data.models
        .map((m) => m.name.trim())
        .filter(isValidLocalModelName)
        .map((id) => ({ id, source: endpoint.name }));
      return { ok: true, models };
    }
    const parsed = OpenAIModelsResponse.safeParse(body);
    if (!parsed.success) return { ok: false, models: [] };
    const models = parsed.data.data
      .map((m) => m.id.trim())
      .filter(isValidLocalModelName)
      .map((id) => ({ id, source: endpoint.name }));
    return { ok: true, models };
  } catch {
    return { ok: false, models: [] };
  }
}

export type DiscoverLocalModelsOptions = {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  ollamaBinary?: string;
  runOllamaList?: (binary: string, env: NodeJS.ProcessEnv) => Promise<string>;
};

/**
 * Discovers local models over HTTP from Ollama, LM Studio, and configured
 * OpenAI-compatible servers. Falls back to `ollama list` asynchronously only
 * if Ollama HTTP fails.
 */
export async function discoverLocalModels(
  env: NodeJS.ProcessEnv = process.env,
  options: DiscoverLocalModelsOptions = {},
): Promise<DiscoveredLocalModel[]> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 1000;
  const endpoints = parseLocalModelEndpoints(env);
  const results = await Promise.all(
    endpoints.map(async (endpoint) => ({
      endpoint,
      result: await queryEndpoint(endpoint, fetchFn, timeoutMs),
    })),
  );

  const discovered: DiscoveredLocalModel[] = [];
  const seen = new Set<string>();
  const add = (model: DiscoveredLocalModel) => {
    const key = `${model.source}:${model.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    discovered.push(model);
  };

  let ollamaHttpOk = false;
  let hasOllamaEndpoint = false;
  for (const { endpoint, result } of results) {
    if (endpoint.kind === "ollama") {
      hasOllamaEndpoint = true;
      if (result.ok) ollamaHttpOk = true;
    }
    for (const model of result.models) add(model);
  }

  if (hasOllamaEndpoint && !ollamaHttpOk && options.ollamaBinary) {
    const runList = options.runOllamaList ?? defaultRunOllamaList;
    try {
      const stdout = await runList(options.ollamaBinary, env);
      for (const id of parseOllamaList(stdout)) {
        add({ id, source: "ollama" });
      }
    } catch {
      // Ollama CLI unavailable or failed; keep models from other endpoints.
    }
  }

  return discovered;
}

const CACHE_TTL_MS = 30_000;
let cache: { key: string; at: number; version: number; models: DiscoveredLocalModel[] } | undefined;
let cacheVersion = 0;
let inFlight: { key: string; promise: Promise<DiscoveredLocalModel[]> } | undefined;

export function localModelsCacheKey(env: NodeJS.ProcessEnv, ollamaBinary?: string): string {
  return [env.OLLAMA_HOST ?? "", env.BATON_LOCAL_MODEL_ENDPOINTS ?? "", ollamaBinary ?? ""].join(
    "\0",
  );
}

export function getCachedLocalModels(
  key: string,
  now = Date.now(),
): { models: DiscoveredLocalModel[]; version: number; stale: boolean } {
  if (!cache || cache.key !== key) {
    return { models: [], version: cacheVersion, stale: true };
  }
  return {
    models: cache.models,
    version: cache.version,
    stale: now - cache.at >= CACHE_TTL_MS,
  };
}

export function refreshLocalModelsCache(
  env: NodeJS.ProcessEnv = process.env,
  options: DiscoverLocalModelsOptions = {},
): Promise<DiscoveredLocalModel[]> {
  const key = localModelsCacheKey(env, options.ollamaBinary);
  if (inFlight && inFlight.key === key) return inFlight.promise;
  const promise = discoverLocalModels(env, options)
    .then((models) => {
      cacheVersion += 1;
      cache = { key, at: Date.now(), version: cacheVersion, models };
      return models;
    })
    .finally(() => {
      if (inFlight?.promise === promise) inFlight = undefined;
    });
  inFlight = { key, promise };
  return promise;
}

export function resetLocalModelsCache(): void {
  cache = undefined;
  inFlight = undefined;
  cacheVersion = 0;
}
