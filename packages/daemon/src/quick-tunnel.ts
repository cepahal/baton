import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Logger } from "pino";

export function startQuickTunnel(port: number, logger: Logger): () => Promise<void> {
  const env = { ...process.env };
  delete env.BATON_TOKEN;
  const child = spawn("cloudflared", ["tunnel", "--url", `http://127.0.0.1:${port}`], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let closing = false;
  let announced = false;
  let spawnError = false;
  const exited = new Promise<void>((resolve) => {
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnError = true;
      logger.warn(
        { code: error.code },
        "Cloudflare tunnel unavailable. Install cloudflared or use --transport tailscale. The viewer is running on loopback.",
      );
    });
    child.once("close", (code) => {
      clearTimeout(startup);
      if (!closing && !spawnError)
        logger.warn({ code }, "Cloudflare tunnel stopped; the loopback viewer is still running");
      resolve();
    });
  });
  const startup = setTimeout(() => {
    if (!announced)
      logger.warn("Cloudflare has not assigned a tunnel URL yet; the loopback viewer is running");
  }, 20_000);
  startup.unref();
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on("line", (line) => {
      if (announced) return;
      const url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i.exec(line)?.[0];
      if (!url) return;
      announced = true;
      clearTimeout(startup);
      logger.info({ url }, `Baton team tunnel: ${url}`);
    });
  }
  return async () => {
    closing = true;
    child.kill();
    const deadline = setTimeout(() => child.kill("SIGKILL"), 2000);
    deadline.unref();
    await exited;
    clearTimeout(deadline);
  };
}
