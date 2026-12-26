import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../../tests/helpers/engine-harness.js";
import { usageLimitNotice } from "./runner.js";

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

describe("engine happy path", () => {
  it("runs a task through ACP, the relay and the fake browser to finish_task", async () => {
    const h = harness({
      script: {
        turns: [
          [
            { say: "Opening the page." },
            { call: "agent-browser.browser_snapshot" },
            { call: "penny.save_artifact", args: { name: "notes.txt", content: "hello" } },
            { call: "penny.finish_task", args: { outcome: "success", summary: "Heading is Example", data: { heading: "Example" } } },
          ],
        ],
      },
    });
    const task = await h.run({ startUrl: "https://example.com" });
    expect(task.status).toBe("succeeded");
    expect(task.result).toMatchObject({ outcome: "success", summary: "Heading is Example", data: { heading: "Example" } });
    expect(task.usage.toolCalls).toBe(2);
    expect(task.usage).toMatchObject({ turns: 2, actions: 2 });

    const log = h.mockLog();
    const prompt = log.find((e) => e.type === "prompt");
    expect(String(prompt?.["text"])).toContain("Open example.com");
    expect(String(prompt?.["text"])).toContain("https://example.com");
    expect(log.find((e) => e.type === "mcp")?.["servers"]).toEqual(expect.arrayContaining(["penny", "agent-browser"]));
    expect(log.some((e) => e.type === "toolResult" && String(e["text"]).includes("Saved artifact"))).toBe(true);

    const artifacts = await h.engine.listArtifacts(task.id);
    expect(artifacts.map((a) => a.name)).toEqual(expect.arrayContaining(["notes.txt", "summary.json"]));
    const summary = artifacts.find((a) => a.name === "summary.json");
    const bytes = (await h.engine.readArtifact(task.id, summary?.id ?? "")).bytes.toString("utf8");
    expect(JSON.parse(bytes)).toMatchObject({ status: "succeeded", outcome: "success" });

    const events: string[] = [];
    for await (const e of h.engine.events(task.id)) events.push(e.type);
    expect(events).toEqual(expect.arrayContaining(["status", "message", "tool_call", "artifact"]));
  });

  it("fails, never succeeds, when the agent ends every turn without calling finish_task", async () => {
    const h = harness({ script: { turns: [[{ say: "I still need the titles, so I will run one more eval and then call finish_task." }], [{ say: "Working on it." }], [{ say: "Almost there." }], [{ say: "Still thinking." }]] } });
    const task = await h.run();
    expect(task.status).toBe("failed");
    expect(task.result?.outcome).toBe("failure");
    expect(task.error).toMatch(/agent stopped without finishing/);
    expect(task.result?.summary).toContain("Still thinking.");
    const prompts = h.mockLog().filter((e) => e.type === "prompt");
    expect(prompts).toHaveLength(4);
    expect(String(prompts[1]?.["text"])).toContain("finish_task");
    expect(String(prompts[3]?.["text"])).toContain("Final reminder");
  });

  it("lets the agent keep working after a reminder and finish in the same session", async () => {
    const h = harness({
      script: {
        turns: [
          [{ say: "I still need the titles." }],
          [{ call: "penny.finish_task", args: { outcome: "success", summary: "Got them", data: ["a", "b", "c"] } }],
        ],
      },
    });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    expect(task.result).toMatchObject({ outcome: "success", summary: "Got them", data: ["a", "b", "c"] });
    expect(h.mockLog().filter((e) => e.type === "prompt")).toHaveLength(2);
    expect(h.mockLog().filter((e) => e.type === "session/new")).toHaveLength(1);
  });

  it("fails with a clear message, without nudging, when the agent stops at its plan's usage limit", async () => {
    const h = harness({ script: { turns: [[{ say: "Claude AI usage limit reached|1764500000" }]] } });
    const task = await h.run();
    expect(task.status).toBe("failed");
    expect(task.error).toContain("usage limit");
    expect(task.error).toContain("once the limit resets");
    expect(h.mockLog().filter((e) => e.type === "prompt")).toHaveLength(1);
  });

  it("tells usage-limit notices apart from ordinary answers", () => {
    expect(usageLimitNotice("You've hit your session limit · resets 3pm")).toBeDefined();
    expect(usageLimitNotice("Rate limit exceeded. Try again later.")).toBeDefined();
    expect(usageLimitNotice("Your Vercel Token Pass 5-hour limit is used up. Resets at 14:00 UTC.")).toBeDefined();
    expect(usageLimitNotice("Your Vercel Token Pass credits are used up until your next billing cycle.")).toBeDefined();
    expect(usageLimitNotice("The heading is Example.")).toBeUndefined();
    expect(usageLimitNotice(`${"long report about rate limits ".repeat(40)}`)).toBeUndefined();
  });

  it("persists task state and events on disk", async () => {
    const h = harness({ script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] } });
    const task = await h.run();
    const dir = join(h.home, "tasks", task.id);
    expect(JSON.parse(readFileSync(join(dir, "task.json"), "utf8")).status).toBe("succeeded");
    const lines = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { seq: number });
    expect(lines.map((l) => l.seq)).toEqual(lines.map((_, i) => i + 1));
  });
});

describe("engine caps", () => {
  it("stops at the step limit", async () => {
    const h = harness({ script: { turns: [[{ repeat: 50, do: [{ call: "agent-browser.browser_snapshot" }] }]] } });
    const task = await h.run({ maxSteps: 3 });
    expect(task.status).toBe("step_limit");
    expect(task.error).toContain("step limit of 3");
    expect(task.usage.steps).toBeGreaterThanOrEqual(4);
    await vi.waitFor(() => expect(h.mockLog().some((e) => e.type === "cancel")).toBe(true));
  });

  it("times out on wall-clock time", async () => {
    const h = harness({ script: { turns: [[{ hang: true }]] } });
    const started = Date.now();
    const task = await h.run({ timeoutSec: 1 });
    expect(task.status).toBe("timed_out");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it.each(["initialize", "session/new"])("enforces the task deadline while %s is stalled", async (phase) => {
    // A silent ACP agent, or a real mock agent blocked on its MCP relay during session/new.
    const silent = { command: process.execPath, args: ["-e", "process.stdin.resume(); setTimeout(() => process.exit(), 5000)"] };
    const h = harness({
      script: { turns: [] },
      browserMcp: false,
      ...(phase === "initialize" ? { agentExtra: silent } : { deps: { relayCommand: silent } }),
    });
    const task = await h.engine.startTask({ prompt: "x", timeoutSec: 1 });
    const done = await h.engine.waitTask(task.id, { timeoutMs: 3000 });
    if (phase === "session/new") expect(h.mockLog().some((e) => e.type === "session/new")).toBe(true);
    expect(done.status).toBe("timed_out");
  });

  it("enforces the per-task budget on usage updates", async () => {
    const h = harness({ script: { turns: [[{ usage: { used: 1000, cost: 0.02 } }, { usage: { used: 2000, cost: 0.5 } }, { hang: true }]] } });
    const task = await h.run({ budgetUsd: 0.1 });
    expect(task.status).toBe("budget_exceeded");
    expect(task.usage.costUsd).toBeCloseTo(0.5);
    expect(task.usage.costSource).toBe("agent");
  });

  it("enforces the rolling daily budget across tasks", async () => {
    const h = harness({
      script: { turns: [[{ usage: { used: 10, cost: 0.4 } }, { hang: true }], [{ say: "never runs" }]] },
      config: { limits: { dailyBudgetUsd: 0.3 } },
    });
    const first = await h.run();
    expect(first.status).toBe("budget_exceeded");
    expect(first.error).toContain("daily budget");
    const second = await h.run();
    expect(second.status).toBe("budget_exceeded");
    expect(second.error).toContain("already used");
    expect(h.mockLog().filter((e) => e.type === "prompt")).toHaveLength(1);
  });

  it("clamps spec caps to config limits", async () => {
    const h = harness({
      script: { turns: [[{ repeat: 50, do: [{ call: "agent-browser.browser_snapshot" }] }]] },
      config: { limits: { maxSteps: 2 } },
    });
    const task = await h.run({ maxSteps: 500 });
    expect(task.status).toBe("step_limit");
  });
});

describe("engine accounting", () => {
  it("estimates cost from reported tokens and pricing", async () => {
    const h = harness({
      script: { turns: [[{ responseUsage: { inputTokens: 1_000_000, outputTokens: 500_000 } }, { call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] },
      agentExtra: { pricing: { inputPerMTok: 0.3, outputPerMTok: 1.2 } },
    });
    const task = await h.run();
    expect(task.usage).toMatchObject({ inputTokens: 1_000_000, outputTokens: 500_000, costSource: "estimated" });
    expect(task.usage.costUsd).toBeCloseTo(0.9);
  });

  it("reads per-turn tokens from _meta.usage", async () => {
    const h = harness({
      script: { turns: [[{ responseUsage: { inputTokens: 100, outputTokens: 50, cachedReadTokens: 20 }, meta: true }]] },
    });
    const task = await h.run();
    expect(task.usage).toMatchObject({ inputTokens: 80, outputTokens: 50, cachedTokens: 20, totalTokens: 150 });
    expect(task.usage.costSource).toBe("unknown");
  });
});

describe("engine human-in-the-loop", () => {
  it("parks the task in waiting_input, resumes on answer, and never stores the code", async () => {
    const h = harness({
      script: {
        turns: [
          [
            { call: "penny.ask_human", args: { kind: "code", prompt: "Enter the SMS code" } },
            { call: "penny.fill_secret", args: { secret_id: "gh", selector: "@e3" } },
            { call: "penny.finish_task", args: { outcome: "success", summary: "logged in" } },
          ],
        ],
      },
    });
    const started = await h.engine.startTask({ prompt: "Log in" });
    const waiting = await h.engine.waitTask(started.id, { until: "done_or_question", timeoutMs: 30_000 });
    expect(waiting.status).toBe("waiting_input");
    expect(waiting.pendingQuestion).toMatchObject({ kind: "code", prompt: "Enter the SMS code" });

    await expect(h.engine.answerQuestion(started.id, "q_wrong", { value: "1" })).rejects.toThrow(/does not match/);
    const resumed = await h.engine.answerQuestion(started.id, waiting.pendingQuestion?.id ?? "", { value: "493021", by: "test" });
    expect(resumed.status).toBe("running");

    const done = await h.engine.waitTask(started.id, { timeoutMs: 30_000 });
    expect(done.status).toBe("succeeded");
    expect(h.mockLog().find((e) => e.type === "toolResult" && String(e["text"]).startsWith("Answer: 493021"))).toBeTruthy();
    expect(h.driver.calls).toContainEqual({ method: "fill", args: ["@e3", "s3cr3t-pass-123"] });

    const disk = readFileSync(join(h.home, "tasks", started.id, "events.jsonl"), "utf8") + readFileSync(join(h.home, "tasks", started.id, "task.json"), "utf8");
    expect(disk).not.toContain("493021");
    expect(disk).not.toContain("s3cr3t-pass-123");
    expect(JSON.stringify(h.mockLog())).not.toContain("s3cr3t-pass-123");
  });

  it("does not count waiting time against the task timeout", async () => {
    const h = harness({
      script: { turns: [[{ call: "penny.ask_human", args: { kind: "text", prompt: "What is the order number?" } }, { call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] },
    });
    const started = await h.engine.startTask({ prompt: "x", timeoutSec: 2 });
    const waiting = await h.engine.waitTask(started.id, { until: "done_or_question", timeoutMs: 30_000 });
    await new Promise((r) => setTimeout(r, 3000));
    await h.engine.answerQuestion(started.id, waiting.pendingQuestion?.id ?? "", { value: "A-1" });
    const done = await h.engine.waitTask(started.id, { timeoutMs: 30_000 });
    expect(done.status).toBe("succeeded");
  });

  it("cancelling while a question is open ends the task as cancelled", async () => {
    const h = harness({ script: { turns: [[{ call: "penny.ask_human", args: { kind: "approval", prompt: "Tap yes on your phone" } }]] } });
    const started = await h.engine.startTask({ prompt: "x" });
    await h.engine.waitTask(started.id, { until: "done_or_question", timeoutMs: 30_000 });
    const cancelled = await h.engine.cancelTask(started.id, "user abort");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.error).toBe("user abort");
  });
});

describe("engine control", () => {
  it("cancels a running task", async () => {
    const h = harness({ script: { turns: [[{ hang: true }]] } });
    const started = await h.engine.startTask({ prompt: "x" });
    await vi.waitFor(() => expect(h.mockLog().some((e) => e.type === "prompt")).toBe(true), { timeout: 10_000 });
    const cancelled = await h.engine.cancelTask(started.id);
    expect(cancelled.status).toBe("cancelled");
    await vi.waitFor(() => expect(h.mockLog().some((e) => e.type === "cancel")).toBe(true), { timeout: 5000 });
  });

  it("queues behind the concurrency cap and rejects when the queue is full", async () => {
    const h = harness({ script: { turns: [[{ hang: true }]] }, config: { limits: { maxConcurrent: 1, maxQueued: 1 } } });
    const first = await h.engine.startTask({ prompt: "one" });
    const second = await h.engine.startTask({ prompt: "two" });
    expect(second.status).toBe("queued");
    await expect(h.engine.startTask({ prompt: "three" })).rejects.toThrow(/queue is full/);
    await h.engine.cancelTask(second.id);
    expect((await h.engine.getTask(second.id))?.status).toBe("cancelled");
    await h.engine.cancelTask(first.id);
  });

  it("delivers steering messages as an extra prompt after the current turn", async () => {
    const h = harness({
      script: {
        turns: [[{ sleep: 800 }, { say: "working" }], [{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]],
      },
    });
    const started = await h.engine.startTask({ prompt: "x" });
    await new Promise((r) => setTimeout(r, 300));
    await h.engine.sendMessage(started.id, "also check the footer");
    const done = await h.engine.waitTask(started.id, { timeoutMs: 30_000 });
    expect(done.status).toBe("succeeded");
    const prompts = h.mockLog().filter((e) => e.type === "prompt");
    expect(String(prompts[1]?.["text"])).toContain("also check the footer");
  });

  it("replays and streams events", async () => {
    const h = harness({ script: { turns: [[{ sleep: 500 }, { say: "hi" }, { call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] } });
    const started = await h.engine.startTask({ prompt: "x" });
    const seen: number[] = [];
    for await (const e of h.engine.events(started.id)) seen.push(e.seq);
    expect(seen).toEqual(seen.map((_, i) => i + 1));
    expect(seen.length).toBeGreaterThan(3);
    const after: number[] = [];
    for await (const e of h.engine.events(started.id, { afterSeq: 2 })) after.push(e.seq);
    expect(after[0]).toBe(3);
  });

  it("returns the current task when waitTask times out", async () => {
    const h = harness({ script: { turns: [[{ hang: true }]] } });
    const started = await h.engine.startTask({ prompt: "x" });
    const current = await h.engine.waitTask(started.id, { timeoutMs: 200 });
    expect(["queued", "running"]).toContain(current.status);
    await h.engine.cancelTask(started.id);
  });
});

describe("engine ACP behaviour", () => {
  it("authenticates when the agent requires it", async () => {
    const h = harness({ script: { caps: { auth: "required" }, turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] } });
    const task = await h.run();
    expect(task.status).toBe("succeeded");
    expect(h.mockLog().some((e) => e.type === "authenticate" && e["methodId"] === "mock-key")).toBe(true);
  });

  it("applies the model through the session config option", async () => {
    const h = harness({ script: { caps: { configModel: true }, turns: [[]] } });
    await h.run({ model: "mock-fast" });
    expect(h.mockLog().find((e) => e.type === "setConfigOption")).toMatchObject({ configId: "model", value: "mock-fast" });
  });

  it("answers permission requests by policy", async () => {
    const h = harness({
      script: {
        turns: [
          [
            { permission: { kind: "execute", title: "rm -rf /" } },
            { permission: { kind: "other", title: "agent-browser: click" } },
            { permission: { kind: "edit", title: "write /etc/passwd", locations: ["/etc/passwd"] } },
            { permission: { kind: "read", title: "read page" } },
          ],
        ],
      },
    });
    await h.run();
    const outcomes = h.mockLog().filter((e) => e.type === "permission").map((e) => [e["title"], (e["outcome"] as { optionId?: string }).optionId]);
    expect(outcomes).toEqual([
      ["rm -rf /", "reject"],
      ["agent-browser: click", "allow"],
      ["write /etc/passwd", "reject"],
      ["read page", "allow"],
    ]);
  });

  it("fails the task when the agent process dies", async () => {
    const h = harness({ script: { turns: [[{ say: "about to crash" }, { crash: 3 }]] } });
    const task = await h.run();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/exited|failed during prompt/);
  });

  it("reports a missing agent binary clearly", async () => {
    const h = harness({ script: { turns: [] }, agentExtra: { command: "definitely-not-an-agent-binary", args: [] } });
    const task = await h.run();
    expect(task.status).toBe("failed");
    expect(task.error).toContain("definitely-not-an-agent-binary");
  });

  it("resumes with session/load when the agent supports it", async () => {
    const h = harness({
      script: { caps: { loadSession: true }, turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "first" } }], [{ call: "penny.finish_task", args: { outcome: "success", summary: "second" } }]] },
    });
    const first = await h.run();
    const second = await h.run({ resumeFrom: first.id, prompt: "Now click Submit" });
    expect(second.status).toBe("succeeded");
    const log = h.mockLog();
    const created = log.find((e) => e.type === "session/new");
    const loaded = log.find((e) => e.type === "session/load");
    expect(created).toBeTruthy();
    expect(loaded).toBeTruthy();
    expect(String(loaded?.["sessionId"])).toMatch(/^mock-session-/);
    expect((await h.engine.getTask(second.id))?.sessionId).toBe(loaded?.["sessionId"]);
    const prompts = log.filter((e) => e.type === "prompt");
    expect(String(prompts[1]?.["text"])).toContain("session was restored");
  });

  it("starts a fresh session with a preface when resume is unsupported", async () => {
    const h = harness({
      script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "Found the price: $5" } }], [{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] },
    });
    const first = await h.run();
    const second = await h.run({ resumeFrom: first.id, prompt: "Now add it to the cart" });
    expect(second.status).toBe("succeeded");
    const log = h.mockLog();
    expect(log.filter((e) => e.type === "session/new")).toHaveLength(2);
    const text = String(log.filter((e) => e.type === "prompt")[1]?.["text"]);
    expect(text).toContain("session not restorable");
    expect(text).toContain("Found the price: $5");
  });
});
