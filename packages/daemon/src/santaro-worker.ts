import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { AgentCommand } from "./agentlink.js";
import { routerBinary } from "./delegation-flow.js";

const Digest = z.object({
  status: z.string(),
  reason: z.string().nullish(),
  latest: z.object({ model: z.string().nullish(), answer: z.string().nullish() }).nullish(),
});
export type WorkerDigest = z.infer<typeof Digest>;

export async function runSantaroWorker(options: {
  server: AgentCommand;
  args: string[];
  cwd: string;
  signal: AbortSignal;
}): Promise<WorkerDigest> {
  let raw: string;
  try {
    const response = await promisify(execFile)(routerBinary(options.server), options.args, {
      cwd: options.cwd,
      windowsHide: true,
      signal: options.signal,
      env: { ...process.env, ...options.server.env },
      encoding: "utf8",
      maxBuffer: 4_000_000,
    });
    raw = response.stdout;
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message: string };
    if (!failure.stdout) throw new Error(failure.stderr?.slice(-800) || failure.message);
    raw = failure.stdout;
  }
  return Digest.parse(JSON.parse(raw));
}
