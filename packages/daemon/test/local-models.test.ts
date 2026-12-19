import { describe, expect, it, vi } from "vitest";
import {
  discoverLocalModels,
  ollamaTagsUrl,
  parseLocalModelEndpoints,
  parseOllamaList,
} from "../src/local-models.js";

describe("local-models", () => {
  it("keeps namespaced models from ollama list", () => {
    const output = [
      "NAME                          ID            SIZE    MODIFIED",
      "qwen3.5:4b                    abc123def456  2.5 GB  2 days ago",
      "hf.co/org/model:Q4_K_M        111222333444  4.1 GB  3 days ago",
      "user/model:tag                555666777888  1.2 GB  4 days ago",
      "bad..name:tag                 999888777666  1.0 GB  5 days ago",
      "meta-llama/Llama-3-8B         aaaaaabbbbbb  4.8 GB  6 days ago",
    ].join("\n");
    expect(parseOllamaList(output)).toEqual([
      "qwen3.5:4b",
      "hf.co/org/model:Q4_K_M",
      "user/model:tag",
      "meta-llama/Llama-3-8B",
    ]);
  });

  it("normalizes OLLAMA_HOST to /api/tags URL", () => {
    expect(ollamaTagsUrl({})).toBe("http://127.0.0.1:11434/api/tags");
    expect(ollamaTagsUrl({ OLLAMA_HOST: "127.0.0.1:11434" })).toBe(
      "http://127.0.0.1:11434/api/tags",
    );
    expect(ollamaTagsUrl({ OLLAMA_HOST: "0.0.0.0:11434" })).toBe("http://127.0.0.1:11434/api/tags");
    expect(ollamaTagsUrl({ OLLAMA_HOST: ":11435" })).toBe("http://127.0.0.1:11435/api/tags");
    expect(ollamaTagsUrl({ OLLAMA_HOST: "http://127.0.0.1:22434/" })).toBe(
      "http://127.0.0.1:22434/api/tags",
    );
  });

  it("parses BATON_LOCAL_MODEL_ENDPOINTS with zod and defaults on invalid JSON", () => {
    const custom = parseLocalModelEndpoints({
      BATON_LOCAL_MODEL_ENDPOINTS: JSON.stringify([
        { name: "vllm", kind: "openai", url: "http://127.0.0.1:8000/v1/models" },
      ]),
    });
    expect(custom).toEqual([
      { name: "vllm", kind: "openai", url: "http://127.0.0.1:8000/v1/models" },
    ]);

    const defaults = parseLocalModelEndpoints({ BATON_LOCAL_MODEL_ENDPOINTS: "{bad json" });
    expect(defaults.map((e) => e.name)).toEqual([
      "ollama",
      "lm-studio",
      "llama-cpp",
      "vllm",
      "jan",
    ]);
  });

  it("queries Ollama and OpenAI-compatible HTTP endpoints and validates responses with zod", async () => {
    const fakeFetch = vi.fn(async (url: string) => {
      if (url.includes("11434")) {
        return new Response(
          JSON.stringify({
            models: [{ name: "hf.co/org/model:Q4_K_M" }, { name: "qwen3.5:4b" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("1234")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "lmstudio-community/Qwen2.5-7B" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("8080")) {
        return new Response(JSON.stringify({ unexpected: true }), { status: 200 });
      }
      throw new Error("connection refused");
    });
    const fakeOllamaCli = vi.fn(async () => "NAME ID\nfallback:1b aaa");

    const models = await discoverLocalModels(
      {},
      {
        fetchFn: fakeFetch as unknown as typeof fetch,
        ollamaBinary: "/usr/bin/ollama",
        runOllamaList: fakeOllamaCli,
      },
    );

    expect(models).toEqual([
      { id: "hf.co/org/model:Q4_K_M", source: "ollama" },
      { id: "qwen3.5:4b", source: "ollama" },
      { id: "lmstudio-community/Qwen2.5-7B", source: "lm-studio" },
    ]);
    expect(fakeOllamaCli).not.toHaveBeenCalled();
  });

  it("does not fall back to ollama list when Ollama HTTP succeeds with empty list", async () => {
    const fakeFetch = vi.fn(
      async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
    );
    const fakeOllamaCli = vi.fn(async () => "NAME ID\nshould-not-run:1b aaa");

    const models = await discoverLocalModels(
      {
        BATON_LOCAL_MODEL_ENDPOINTS: JSON.stringify([
          { name: "ollama", kind: "ollama", url: "http://127.0.0.1:11434/api/tags" },
        ]),
      },
      {
        fetchFn: fakeFetch as unknown as typeof fetch,
        ollamaBinary: "/usr/bin/ollama",
        runOllamaList: fakeOllamaCli,
      },
    );

    expect(models).toEqual([]);
    expect(fakeOllamaCli).not.toHaveBeenCalled();
  });

  it("falls back to async ollama list only when Ollama HTTP fails", async () => {
    const fakeFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const fakeOllamaCli = vi.fn(
      async () => "NAME ID SIZE\nuser/model:tag 123 1GB\nqwen3.5:4b 456 2GB",
    );

    const models = await discoverLocalModels(
      {
        BATON_LOCAL_MODEL_ENDPOINTS: JSON.stringify([
          { name: "ollama", kind: "ollama", url: "http://127.0.0.1:11434/api/tags" },
        ]),
      },
      {
        fetchFn: fakeFetch as unknown as typeof fetch,
        ollamaBinary: "/usr/bin/ollama",
        runOllamaList: fakeOllamaCli,
      },
    );

    expect(fakeOllamaCli).toHaveBeenCalledTimes(1);
    expect(models).toEqual([
      { id: "user/model:tag", source: "ollama" },
      { id: "qwen3.5:4b", source: "ollama" },
    ]);
  });
});
