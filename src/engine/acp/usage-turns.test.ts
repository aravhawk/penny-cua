import { expect, it } from "vitest";
import { UsageMeter } from "./usage.js";

it("does not log a previous prompt's tokens when the next response omits usage", () => {
  const meter = new UsageMeter();
  meter.promptResponse({ usage: { inputTokens: 17, outputTokens: 5 } });
  meter.promptResponse({ stopReason: "end_turn" });
  expect(meter.lastPromptTokens).toBeUndefined();
  expect(meter.usage.totalTokens).toBe(22);
});

it("limits a cache discount to the input of the prompt reporting it", () => {
  const meter = new UsageMeter({ inputPerMTok: 1, cachedPerMTok: 0.1, outputPerMTok: 2 });
  meter.promptResponse({ usage: { inputTokens: 100, cachedReadTokens: 200 } });
  const delta = meter.promptResponse({ usage: { inputTokens: 100 } });
  expect(meter.usage).toMatchObject({ inputTokens: 100, cachedTokens: 100, totalTokens: 200 });
  expect(meter.usage.costUsd).toBeCloseTo(0.00011, 9);
  expect(delta).toBeCloseTo(0.0001, 9);
});
