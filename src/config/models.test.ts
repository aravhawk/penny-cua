import { describe, expect, it } from "vitest";
import { configSchema } from "./schema.js";
import { isLargeModel } from "./models.js";

describe("isLargeModel", () => {
  it("refuses the big models and accepts the small ones", () => {
    for (const model of ["claude-sonnet-5-5", "anthropic/claude-opus-5-5", "claude-fable-5-2", "gpt-6.2-sol", "gpt-6-sol", "openai/gpt-6.2-astra", "gpt-5.5", "deepseek/deepseek-v4-pro", "zai-org/glm-5.3", "moonshotai/kimi-k3.1-pro", "qwen/qwen3.8-max"]) expect(isLargeModel(model), model).toBe(true);
    for (const model of ["deepseek/deepseek-v4.1-flash", "z-ai/glm-5.3-flash", "z-ai/glm-5.3-flashx", "gpt-6-luna", "claude-haiku-5-5", "qwen/qwen3.8-flash"]) expect(isLargeModel(model), model).toBe(false);
  });
});

describe("vision and escalation config", () => {
  it("defaults to the agent's own model for both, on, with no second model", () => {
    const config = configSchema.parse({});
    expect(config.vision).toMatchObject({ enabled: true, lowPx: 512, maxCalls: 6 });
    expect(config.vision.model).toBeUndefined();
    expect(config.escalation).toMatchObject({ enabled: true, effort: "max", steps: 8, maxPerTask: 2 });
    expect(config.escalation.model).toBeUndefined();
  });
  it("accepts Haiku and Luna when configured on purpose", () => {
    expect(configSchema.parse({ escalation: { model: "claude-haiku-5-5" }, vision: { model: "gpt-6-luna" } }).escalation.model).toBe("claude-haiku-5-5");
  });
  it("refuses a large model as the vision or escalation model", () => {
    expect(configSchema.safeParse({ escalation: { model: "claude-sonnet-5-5" } }).success).toBe(false);
    expect(configSchema.safeParse({ vision: { model: "openai/gpt-6.2-sol" } }).success).toBe(false);
    expect(configSchema.safeParse({ escalation: { model: "claude-opus-5-5" } }).error?.issues[0]?.message).toContain("too large");
  });
});
