import { spawn } from "node:child_process";
import { join } from "node:path";
import { keepFlag, log, waitForServer, withStack } from "./lib.mjs";

const ROOT = join(import.meta.dirname, "../..");
const env = { BATON_TEST_SPEED: process.env.BATON_TEST_SPEED ?? "3", BATON_TEST_MAX_GAP: "3" };

function playwright() {
  const extra = process.argv.slice(2).filter((a) => a !== "--keep");
  return new Promise((resolve) => {
    const child = spawn(["pnpm --filter @baton/e2e exec playwright test", ...extra].join(" "), {
      cwd: ROOT,
      stdio: "inherit",
      shell: true,
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const code = await withStack(
  { env, keep: keepFlag, machines: ["alice", "bob", "grace"] },
  async () => {
    await waitForServer();
    log("server up; running Playwright");
    return playwright();
  },
);
process.exit(code);
