import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../tests/helpers/engine-harness.js";
import { buildPrompt } from "./prompt.js";

const DEEPSEEK = "deepseek/deepseek-v4.1-flash";
const GLM = "z-ai/glm-5.3-flash";

const harnesses: Harness[] = [];
function harness(...args: Parameters<typeof createHarness>): Harness {
  const h = createHarness(...args);
  harnesses.push(h);
  return h;
}
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

const finish = { call: "penny.finish_task", args: { outcome: "success", summary: "done" } };
const snapshot = { call: "agent-browser.browser_snapshot" };
const options = { caps: { models: [DEEPSEEK, GLM] }, agentExtra: { model: DEEPSEEK } };

describe("a pinned model", () => {
  it("is selected over ACP and shown on every step", async () => {
    const h = harness({ script: { ...options, turns: [[snapshot, finish]] }, agentExtra: { model: GLM } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    expect(h.mockLog().filter((e) => e.type === "setConfigOption").map((e) => e.value)).toEqual([GLM]);
    expect(task.usage.models).toEqual({ [GLM]: 1 });
  });

  it("fails the task instead of quietly running on the agent's default when the agent does not offer it", async () => {
    const h = harness({ script: { caps: { models: ["something/else"] }, turns: [[finish]] }, agentExtra: { model: DEEPSEEK } });
    const task = await h.run();
    expect(task.status).toBe("failed");
    expect(task.error).toContain('could not select model "deepseek/deepseek-v4.1-flash"');
    expect(h.mockLog().some((e) => e.type === "prompt")).toBe(false);
  });
});

describe("escalation", () => {
  const stuck = { rpc: { path: "/stuck", body: { reason: "ref_error" } } };
  const withEffort = { caps: { models: [DEEPSEEK, GLM], efforts: ["high", "low", "max"] }, agentExtra: { model: DEEPSEEK } };
  const turns = [[snapshot, stuck, { sleep: 20_000 }], [snapshot, snapshot, { sleep: 20_000 }], [finish]];

  it("retries on the same model at max effort with a screenshot, then restores the effort", async () => {
    const h = harness({ config: { escalation: { agent: "mock", steps: 2 } }, script: { ...withEffort, turns }, agentExtra: { model: DEEPSEEK } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    const log = h.mockLog();
    expect(log.filter((e) => e.type === "setConfigOption").map((e) => [e["configId"], e["value"]])).toEqual([["effort", "max"], ["effort", "high"]]);
    const prompts = log.filter((e) => e.type === "prompt") as unknown as Array<{ model: string; effort: string; text: string; images: number }>;
    expect(prompts.map((p) => [p.model, p.effort])).toEqual([[DEEPSEEK, "high"], [DEEPSEEK, "max"], [DEEPSEEK, "high"]]);
    expect(prompts[1]).toMatchObject({ images: 1 });
    expect(prompts[1]?.text).toContain("stuck (ref_error)");
    expect(task.usage.escalations).toBe(1);
    expect(task.usage.visionCalls).toBe(1);
    expect(Object.keys(task.usage.models)).toEqual([DEEPSEEK]);
  });

  it("switches model as well only when escalation.model is set", async () => {
    const h = harness({ config: { escalation: { agent: "mock", model: GLM, steps: 2 } }, script: { ...withEffort, turns }, agentExtra: { model: DEEPSEEK } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    const prompts = h.mockLog().filter((e) => e.type === "prompt") as unknown as Array<{ model: string; effort: string }>;
    expect(prompts.map((p) => [p.model, p.effort])).toEqual([[DEEPSEEK, "high"], [GLM, "max"], [DEEPSEEK, "high"]]);
  });

  it("still retries with the screenshot when the agent offers no effort option", async () => {
    const h = harness({ config: { escalation: { agent: "mock", steps: 2 } }, script: { ...options, turns }, agentExtra: { model: DEEPSEEK } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    expect(h.mockLog().some((e) => e.type === "setConfigOption")).toBe(false);
    expect(task.usage.escalations).toBe(1);
  });

  it("does not escalate when it is off, and never more than maxPerTask times", async () => {
    const repeat = { rpc: { path: "/stuck", body: { reason: "repeat" } } };
    const off = harness({ config: { escalation: { agent: "mock", enabled: false } }, script: { ...withEffort, turns: [[snapshot, repeat, finish]] }, agentExtra: { model: DEEPSEEK } });
    const quiet = await off.run();
    expect(quiet.usage.escalations).toBe(0);
    expect(off.mockLog().some((e) => e.type === "setConfigOption")).toBe(false);
    const capped = harness({
      config: { escalation: { agent: "mock", steps: 1, maxPerTask: 1 } },
      script: { ...withEffort, turns: [[repeat, { sleep: 20_000 }], [snapshot, { sleep: 20_000 }], [repeat, finish]] },
      agentExtra: { model: DEEPSEEK },
    });
    const task = await capped.run();
    expect(task.status).toBe("succeeded");
    expect(task.usage.escalations).toBe(1);
  });
});

describe("vision", () => {
  const look = { rpc: { path: "/look", body: { reason: "empty tree", question: "Which element is the red swatch?" } } };

  it("by default has the proxy put the screenshot in front of the agent's own model, and counts it", async () => {
    const h = harness({ script: { ...options, turns: [[look, finish]] }, agentExtra: { model: DEEPSEEK } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    expect(task.usage.visionCalls).toBe(1);
    const log = h.mockLog();
    expect(log.filter((e) => e.type === "prompt")).toHaveLength(1);
    expect(log.find((e) => e.type === "rpc" && e["path"] === "/look")?.["body"]).toBe('{"capture":true}');
  });

  it("leaves the pre-submit check to a helper model, since the agent's own model would need a turn to answer it", async () => {
    const check = { rpc: { path: "/look", body: { reason: "final submit", question: "q" } } };
    const h = harness({ script: { ...options, turns: [[check, finish]] }, agentExtra: { model: DEEPSEEK } });
    const task = await h.run();
    expect(task.usage.visionCalls).toBe(0);
    expect(h.mockLog().find((e) => e.type === "rpc" && e["path"] === "/look")?.["body"]).toBe("{}");
  });

  it("stops after maxCalls", async () => {
    const h = harness({ config: { vision: { maxCalls: 1 } }, script: { ...options, turns: [[look, look, finish]] }, agentExtra: { model: DEEPSEEK } });
    const task = await h.run();
    expect(task.usage.visionCalls).toBe(1);
    const looks = h.mockLog().filter((e) => e.type === "rpc" && e["path"] === "/look");
    expect(looks.map((e) => e["body"])).toEqual(['{"capture":true}', "{}"]);
  });

  it("asks a helper model in its own session only when vision.model is set", async () => {
    const h = harness({
      config: { vision: { agent: "mock", model: GLM } },
      script: { ...options, turns: [[look, { say: "@e3 is the red swatch" }, finish]] },
      agentExtra: { model: DEEPSEEK },
    });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    expect(task.usage.visionCalls).toBe(1);
    const log = h.mockLog();
    const helperPrompt = log.find((e) => e.type === "prompt" && e["images"] === 1);
    expect(helperPrompt).toMatchObject({ model: GLM });
    expect(String(helperPrompt?.["text"])).toContain("never give pixel coordinates");
    expect(log.find((e) => e.type === "rpc" && e["path"] === "/look")?.["body"]).toContain("@e3 is the red swatch");
  });
});

describe("append-only transcript", () => {
  it("builds the same first prompt every time, so the provider's cache prefix never changes", () => {
    const input = { spec: { prompt: "Open example.com" }, limits: { maxSteps: 60, timeoutSec: 900 }, toolNames: ["finish_task"] };
    expect(buildPrompt(input)).toBe(buildPrompt(input));
    expect(buildPrompt(input)).not.toMatch(/\d{4}-\d{2}-\d{2}|[0-9a-f]{12,}/);
  });
});
