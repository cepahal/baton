import react from "@vitejs/plugin-react";
import { defaultClientConditions, defaultServerConditions, defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { z } from "zod";

// `pnpm dev` proxies to the daemon on BATON_PORT (same default as `baton start`).
const port = z.coerce.number().int().min(1).max(65535).default(7777).parse(process.env.BATON_PORT);

export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === "mcp-app" ? [viteSingleFile()] : [])],
  // The desktop shell shows opening.html while it starts the daemon.
  build:
    mode === "mcp-app"
      ? { outDir: "dist-mcp" }
      : { rollupOptions: { input: { main: "index.html", opening: "opening.html" } } },
  resolve: {
    // Resolve workspace packages to their TypeScript source (the "source" export condition).
    conditions: ["source", ...defaultClientConditions],
  },
  // Tests render on the server side: resolve core's source there too, not a stale build.
  ssr: { resolve: { conditions: ["source", ...defaultServerConditions] } },
  server: {
    // `pnpm dev`: the daemon serves the API and socket; Vite serves the app.
    proxy: {
      "/local": `http://127.0.0.1:${port}`,
      "/sessions": `http://127.0.0.1:${port}`,
      "/canvas": `http://127.0.0.1:${port}`,
      "/handoffs": `http://127.0.0.1:${port}`,
      "/inbox": `http://127.0.0.1:${port}`,
      "/notes": `http://127.0.0.1:${port}`,
      "/blobs": `http://127.0.0.1:${port}`,
      "/ws": { target: `ws://127.0.0.1:${port}`, ws: true },
    },
  },
}));
