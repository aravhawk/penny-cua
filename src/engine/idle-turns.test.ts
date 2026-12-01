import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../tests/helpers/engine-harness.js";

/**
 * Regression: a model (command-code / deepseek-v4.1-flash) emitted a thought like "Let me snapshot the page" and
 * ended its turn with no tool call. The harness spent its two per-task reminders on that and failed the task with
 * "it ended its turn without calling finish_task, even after 2 reminders", over and over.
 */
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

const DEEPSEEK = "deepseek/deepseek-v4.1-flash";
const think = { think: "Let me snapshot the page" };
const snapshot = { call: "agent-browser.browser_snapshot" };
const finish = { call: "penny.finish_task", args: { outcome: "success", summary: "Heading is Example", data: { heading: "Example" } } };
const prompts = (h: Harness): string[] => h.mockLog().filter((e) => e.type === "prompt").map((e) => String(e["text"]));

describe("turns that end without a tool call", () => {
  it("re-prompts a reasoning-only turn to make the tool call, and keeps going past the old two-reminder budget", async () => {
    // Five reasoning-only turns over the task, never more than two in a row, with real work in between.
    const h = harness({ script: { turns: [[think], [snapshot], [think], [think], [snapshot], [think], [snapshot], [think], [finish]] } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    expect(task.error).toBeUndefined();
    const sent = prompts(h);
    expect(sent).toHaveLength(9);
    // After a reasoning-only turn the agent is told to make the step it planned, not to wrap up.
    expect(sent[1]).toMatch(/reasoning only and no tool call/);
    expect(sent[1]).toMatch(/make that tool call now/);
    expect(sent[1]).not.toMatch(/Final reminder/);
  });

  it("gives every stretch of idle turns its own reminders once the agent makes progress", async () => {
    const said = { say: "I will look at the page next." };
    // Eight reminders in all: the old per-task budget of two failed this task at the third.
    const turns = [[said], [said], [snapshot], [said], [said], [snapshot], [said], [said], [finish]];
    const h = harness({ script: { turns } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    const events = [];
    for await (const e of h.engine.events(task.id)) events.push(e);
    const logs = events.flatMap((e) => (e.type === "log" && /without finish_task/.test(e.text) ? [e.text] : []));
    // A turn that worked and then stopped is reminded without spending the idle budget; idle turns count from 1 again.
    expect(logs.map((t) => /reminder (\d) of 3 in a row/.exec(t)?.[1] ?? "worked")).toEqual(["1", "2", "worked", "1", "2", "worked", "1", "2"]);
  });

  it("still fails, bounded, when the agent never makes a tool call again", async () => {
    const h = harness({ script: { turns: Array.from({ length: 10 }, () => [think]) } });
    const task = await h.run();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/agent stopped without finishing.*3 reminders in a row/);
    const sent = prompts(h);
    expect(sent).toHaveLength(4);
    expect(sent[3]).toContain("Final reminder");
  });

  it("does not count the first idle turn after a working turn as the second in a row", async () => {
    const h = harness({
      config: { escalation: { agent: "mock", steps: 2 } },
      script: { caps: { models: [DEEPSEEK], efforts: ["high", "low", "max"] }, turns: [[snapshot], [think], [snapshot, finish]] },
      agentExtra: { model: DEEPSEEK },
    });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    const sent = h.mockLog().filter((e) => e.type === "prompt") as unknown as Array<{ effort: string; text: string }>;
    expect(sent.map((p) => p.effort)).toEqual(["high", "high", "high"]);
    expect(sent[2]?.text).toMatch(/reasoning only and no tool call/);
    expect(task.usage.escalations).toBe(0);
  });

  it("resets the idle count after a working turn even when a steering message is waiting", async () => {
    const h = harness({ script: { turns: [[think], [think], [snapshot, { sleep: 1500 }], [think], [finish]] } });
    const started = await h.engine.startTask({ prompt: "Open example.com and report the heading" });
    const deadline = Date.now() + 30_000;
    while (prompts(h).length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await h.engine.sendMessage(started.id, "Use the second heading instead");
    const task = await h.engine.waitTask(started.id, { timeoutMs: 30_000 });
    expect(task.status).toBe("succeeded");
    const sent = prompts(h);
    expect(sent[3]).toContain("Use the second heading instead");
    // The turn that answered the steering message was idle: the first in a row, not the third.
    expect(sent[4]).toMatch(/reasoning only and no tool call/);
    expect(sent[4]).not.toMatch(/Final reminder/);
    const events = [];
    for await (const e of h.engine.events(task.id)) events.push(e);
    const logs = events.flatMap((e) => (e.type === "log" && /reminder \d of 3 in a row/.test(e.text) ? [/reminder (\d)/.exec(e.text)?.[1]] : []));
    expect(logs).toEqual(["1", "2", "1"]);
  });

  it("does not treat a rejected finish_task as progress that resets the idle count", async () => {
    const badFinish = { call: "penny.finish_task", args: { outcome: "success", summary: "done" } };
    const h = harness({ script: { turns: [[think], [badFinish], [think], [think], [snapshot, finish]] } });
    const task = await h.run({ outputSchema: { type: "object", required: ["heading"] } });
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/3 reminders in a row/);
    expect(h.mockLog().some((e) => e.type === "toolResult" && String(e["text"]).includes("does not match the output schema"))).toBe(true);
    expect(prompts(h)).toHaveLength(4);
  });

  it("retries at a higher reasoning effort after two idle turns in a row, when escalation applies to the agent", async () => {
    const h = harness({
      config: { escalation: { agent: "mock", steps: 2 } },
      script: { caps: { models: [DEEPSEEK], efforts: ["high", "low", "max"] }, turns: [[think], [think], [snapshot, finish]] },
      agentExtra: { model: DEEPSEEK },
    });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    const log = h.mockLog();
    const sent = log.filter((e) => e.type === "prompt") as unknown as Array<{ effort: string; text: string }>;
    expect(sent.map((p) => p.effort)).toEqual(["high", "high", "max"]);
    expect(sent[2]?.text).toMatch(/stuck \(your turns ended without a tool call\)/);
    expect(task.usage.escalations).toBe(1);
  });
});
