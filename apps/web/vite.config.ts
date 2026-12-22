import react from "@vitejs/plugin-react";
import { defaultClientConditions, defaultServerConditions, defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { z } from "zod";

const port = z.coerce.number().int().min(1).max(65535).default(7777).parse(process.env.BATON_PORT);

export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === "mcp-app" ? [viteSingleFile()] : [])],
  build:
    mode === "mcp-app"
      ? { outDir: "dist-mcp" }
      : { rollupOptions: { input: { main: "index.html", opening: "opening.html" } } },
  resolve: {
    conditions: ["source", ...defaultClientConditions],
  },
  ssr: { resolve: { conditions: ["source", ...defaultServerConditions] } },
  server: {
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
