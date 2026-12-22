import { describe, expect, it } from "vitest";
import { SANTARO_MODELS, SantaroUsage } from "../src/index.js";

describe("SantaroUsage", () => {
  it("accepts every model name Santaro reports, ollama included", () => {
    const parsed = SantaroUsage.parse({
      enabled: true,
      models: SANTARO_MODELS.map((model) => ({ model, five_hour_pct: 0, weekly_pct: 0 })),
      history: [{ model: "ollama", at: 1, tokens: 2 }],
      sessions: [
        { task_id: "t", model: "ollama", tokens: 2, at: 1, category: "test", status: "completed" },
      ],
    });
    expect(parsed.models.map((quota) => quota.model)).toContain("ollama");
  });
});
