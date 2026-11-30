import { describe, expect, it } from "vitest";
import { UsageMeter } from "./usage.js";

const pricing = { inputPerMTok: 1, outputPerMTok: 4, cachedPerMTok: 0.1 };

describe("UsageMeter", () => {
  it("prefers the agent-reported cumulative USD cost and returns deltas", () => {
    const m = new UsageMeter(pricing);
    expect(m.usageUpdate({ used: 100, cost: { amount: 0.01, currency: "USD" } })).toBeCloseTo(0.01);
    expect(m.usageUpdate({ used: 200, cost: { amount: 0.03, currency: "usd" } })).toBeCloseTo(0.02);
    expect(m.usage).toMatchObject({ costUsd: 0.03, costSource: "agent" });
    expect(m.sessionCostUsd).toBe(0.03);
  });

  it("subtracts a resume baseline from cumulative session cost", () => {
    const m = new UsageMeter(undefined, 0.2);
    m.usageUpdate({ used: 1, cost: { amount: 0.25, currency: "USD" } });
    expect(m.usage.costUsd).toBeCloseTo(0.05);
    m.usageUpdate({ used: 1, cost: { amount: 0.1, currency: "USD" } });
    expect(m.usage.costUsd).toBe(0);
  });

  it("ignores non-USD costs", () => {
    const m = new UsageMeter();
    m.usageUpdate({ used: 5, cost: { amount: 9, currency: "credits" } });
    expect(m.usage.costSource).toBe("unknown");
  });

  it("prices reported tokens, discounting cached input", () => {
    const m = new UsageMeter(pricing);
    m.promptResponse({ stopReason: "end_turn", usage: { inputTokens: 1_000_000, outputTokens: 250_000, cachedReadTokens: 500_000 } });
    expect(m.usage).toMatchObject({ inputTokens: 500_000, outputTokens: 250_000, cachedTokens: 500_000, totalTokens: 1_250_000, costSource: "estimated" });
    expect(m.usage.costUsd).toBeCloseTo(0.5 + 0.05 + 1);
  });

  it("prefers _meta.usage over top-level usage and accumulates turns", () => {
    const m = new UsageMeter();
    m.promptResponse({ usage: { inputTokens: 999, outputTokens: 999 }, _meta: { usage: { inputTokens: 10, outputTokens: 5 } } });
    m.promptResponse({ _meta: { usage: { input_tokens: 20, output_tokens: 1 } } });
    expect(m.usage).toMatchObject({ inputTokens: 30, outputTokens: 6, totalTokens: 36 });
  });

  it("estimates from context size and output length when only usage_update is available", () => {
    const m = new UsageMeter(pricing);
    m.agentText(4000);
    m.usageUpdate({ used: 2_000_000 });
    expect(m.usage).toMatchObject({ inputTokens: 2_000_000, outputTokens: 1000, costSource: "estimated" });
    expect(m.hasSignal).toBe(true);
  });

  it("reports unknown cost without pricing and counts steps", () => {
    const m = new UsageMeter();
    expect(m.toolCall()).toBe(1);
    expect(m.toolCall()).toBe(2);
    m.promptResponse({ usage: { inputTokens: 10, outputTokens: 10 } });
    expect(m.usage).toMatchObject({ steps: 2, toolCalls: 2, costUsd: 0, costSource: "unknown" });
  });

  it("counts a turn for each call that starts while none is running, and actions beyond the call itself", () => {
    const m = new UsageMeter();
    m.toolCall("a");
    m.toolCall("b");
    m.toolDone("a");
    m.toolDone("b");
    m.toolCall("c");
    m.toolDone("c");
    m.toolCall("d");
    m.addActions(4);
    m.addActions(-3);
    expect(m.usage).toMatchObject({ toolCalls: 4, turns: 3, actions: 8 });
  });

  it("never reports a negative delta and handles junk responses", () => {
    const m = new UsageMeter(pricing);
    m.usageUpdate({ used: 1, cost: { amount: 0.5, currency: "USD" } });
    expect(m.usageUpdate({ used: 1, cost: { amount: 0.4, currency: "USD" } })).toBe(0);
    expect(m.promptResponse(null)).toBe(0);
    expect(m.promptResponse({ usage: { inputTokens: -5, outputTokens: "x" } })).toBe(0);
  });
});
