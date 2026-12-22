import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonName } from "@baton/core";
import { z } from "zod";
import { DEFAULT_OLLAMA_URL } from "./ollama.js";

export const DEFAULT_PORT = 7777;
export const DEFAULT_BUFFER_MB = 256;
export const DEFAULT_RECENT = 5;
export const HOST = "127.0.0.1";
export const TEAM_HOST = "0.0.0.0";
export const DEFAULT_QUEUE_MB = 64;
export const MIN_TOKEN_LENGTH = 16;

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const int = (min: number) => z.coerce.number().int().min(min);

export const DEFAULT_SUMMARIZER_MODEL = "claude-opus-5-5";

export const SUMMARIZERS = ["off", "ollama", "anthropic"] as const;
export type SummarizerKind = (typeof SUMMARIZERS)[number];

const summarizerFields = {
  summarizer: z.enum(SUMMARIZERS),
  summarizerModel: z.string().min(1).optional(),
  ollamaUrl: z.string().url(),
};

export type SummarizerConfig = {
  summarizer: SummarizerKind;
  summarizerModel?: string | undefined;
  ollamaUrl: string;
};

export const DaemonConfig = z.object({
  ...summarizerFields,
  port: int(0).max(65535),
  projectsDir: z.string().min(1),
  codexDir: z.string().min(1),
  cursorDir: z.string().min(1),
  stateFile: z.string().min(1),
  backlog: z.union([z.literal("all"), int(0)]),
  bufferMb: int(1),
  bufferSize: int(1).optional(),
  activeMinutes: int(1),
  recent: int(0),
  poll: z.boolean(),
  sharedCompute: z.boolean().optional(),
  logLevel: z.enum(LOG_LEVELS),
  webDir: z.string().min(1),
  remote: z
    .object({
      server: z.url({ protocol: /^(wss?|https?)$/ }),
      token: z.string().min(1),
      name: DaemonName,
      queueDir: z.string().min(1),
      queueMb: int(1),
    })
    .optional(),
});
export type DaemonConfig = z.infer<typeof DaemonConfig>;
export type RemoteConfig = NonNullable<DaemonConfig["remote"]>;

export const ServeConfig = z.object({
  ...summarizerFields,
  host: z.string().min(1),
  port: int(0).max(65535),
  token: z
    .string()
    .min(MIN_TOKEN_LENGTH, `BATON_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`),
  bufferMb: int(1),
  bufferSize: int(1).optional(),
  activeMinutes: int(1),
  logLevel: z.enum(LOG_LEVELS),
  webDir: z.string().min(1),
});
export type ServeConfig = z.infer<typeof ServeConfig>;

export function defaultDaemonName(): string {
  let name = "";
  try {
    name = userInfo().username;
  } catch {}
  const clean = name
    .replace(/[^p{L}p{N} ._@-]/gu, "-")
    .slice(0, 64)
    .trim();
  return clean === "" ? "baton" : clean;
}

export const defaultWebDir = () =>
  fileURLToPath(new URL("../../../apps/web/dist", import.meta.url));

export const defaultProjectsDir = () => join(homedir(), ".claude", "projects");
export const defaultCodexDir = () => join(homedir(), ".codex", "sessions");
export const defaultCursorDir = () => join(homedir(), ".cursor", "projects");

export function defaultStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const base =
    process.platform === "win32"
      ? (env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : (env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"));
  return join(base, "baton", "state.json");
}

export function resolveConfig(
  input: Partial<Record<Exclude<keyof DaemonConfig, "remote">, unknown>> & {
    remote?: Partial<Record<keyof RemoteConfig, unknown>> | undefined;
  },
): DaemonConfig {
  const stateFile = input.stateFile ?? defaultStateFile();
  const config = DaemonConfig.parse({
    port: input.port ?? DEFAULT_PORT,
    projectsDir: input.projectsDir ?? defaultProjectsDir(),
    codexDir: input.codexDir ?? defaultCodexDir(),
    cursorDir: input.cursorDir ?? defaultCursorDir(),
    stateFile,
    backlog: input.backlog ?? "all",
    bufferMb: input.bufferMb ?? DEFAULT_BUFFER_MB,
    bufferSize: input.bufferSize,
    activeMinutes: input.activeMinutes ?? 120,
    recent: input.recent ?? DEFAULT_RECENT,
    poll: input.poll ?? false,
    sharedCompute: input.sharedCompute ?? false,
    logLevel: input.logLevel ?? "info",
    webDir: input.webDir ?? defaultWebDir(),
    summarizer: input.summarizer ?? "ollama",
    summarizerModel: input.summarizerModel,
    ollamaUrl: input.ollamaUrl ?? DEFAULT_OLLAMA_URL,
    remote: input.remote && {
      server: input.remote.server,
      token: input.remote.token,
      name: input.remote.name ?? defaultDaemonName(),
      queueDir:
        input.remote.queueDir ??
        (typeof stateFile === "string" ? join(dirname(stateFile), "queue") : undefined),
      queueMb: input.remote.queueMb ?? DEFAULT_QUEUE_MB,
    },
  });
  return {
    ...config,
    projectsDir: resolve(config.projectsDir),
    codexDir: resolve(config.codexDir),
    cursorDir: resolve(config.cursorDir),
    stateFile: resolve(config.stateFile),
    webDir: resolve(config.webDir),
    ...(config.remote
      ? { remote: { ...config.remote, queueDir: resolve(config.remote.queueDir) } }
      : {}),
  };
}

export function resolveServeConfig(
  input: Partial<Record<keyof ServeConfig, unknown>>,
): ServeConfig {
  const config = ServeConfig.parse({
    host: input.host ?? TEAM_HOST,
    port: input.port ?? DEFAULT_PORT,
    token: input.token,
    bufferMb: input.bufferMb ?? DEFAULT_BUFFER_MB,
    bufferSize: input.bufferSize,
    activeMinutes: input.activeMinutes ?? 24 * 60,
    logLevel: input.logLevel ?? "info",
    webDir: input.webDir ?? defaultWebDir(),
    summarizer: input.summarizer ?? "ollama",
    summarizerModel: input.summarizerModel,
    ollamaUrl: input.ollamaUrl ?? DEFAULT_OLLAMA_URL,
  });
  return { ...config, webDir: resolve(config.webDir) };
}
