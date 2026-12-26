import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import type { AcpConnection, AcpConnectionOptions } from "../engine/acp/client.js";
import { resolveAgentConfig } from "../engine/acp/presets.js";
import { silentLogger } from "../util/logger.js";
import { VisionHelper } from "./helper.js";

function fixture(respond: (question: string, update: AcpConnectionOptions["onUpdate"]) => Promise<void>) {
  let opened = 0;
  let closed = 0;
  const helper = new VisionHelper({
    agent: resolveAgentConfig(configSchema.parse({})),
    cwd: ".",
    model: "test",
    logger: silentLogger,
    redact: (s) => s,
    timeoutMs: 5000,
    open: async ({ onUpdate }) => {
      opened++;
      return {
        startSession: async () => ({ configOptions: [] }),
        applyModel: async () => {},
        prompt: async (text: string) => respond(text.split("\n").at(-1)!, onUpdate),
        cancel: async () => {},
        close: async () => { closed++; },
      } as unknown as AcpConnection;
    },
  });
  return { helper, counts: () => ({ opened, closed }), ask: (question: string) => helper.ask(Buffer.from("png"), question) };
}

describe("vision helper sessions", () => {
  it("uses each fresh session's final cumulative cost, including a smaller second charge", async () => {
    const f = fixture(async (question, update) => {
      for (const amount of question === "first" ? [0.01, 0.04] : question === "second" ? [0.02] : []) {
        update({ sessionUpdate: "usage_update", used: 100, size: 1000, cost: { currency: "USD", amount } });
      }
    });
    expect((await f.ask("first")).costUsd).toBe(0.04);
    expect((await f.ask("second")).costUsd).toBe(0.02);
    expect((await f.ask("unreported")).costUsd).toBe(0);
    await f.helper.close();
  });

  it("isolates overlapping answers and closes the single helper process", async () => {
    const f = fixture(async (question, update) => {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: question } });
      await Promise.resolve();
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "!" } });
    });
    const answers = await Promise.all([f.ask("one"), f.ask("two")]);
    await f.helper.close();
    expect(answers.map((a) => a.text)).toEqual(["one!", "two!"]);
    expect(f.counts()).toEqual({ opened: 1, closed: 1 });
  });

  it("continues the queue after a failed prompt", async () => {
    const f = fixture(async (question, update) => {
      if (question === "first") throw new Error("failed");
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    });
    const first = f.ask("first");
    const next = f.ask("next");
    await expect(first).rejects.toThrow("failed");
    await expect(next).resolves.toEqual({ text: "ok", costUsd: 0 });
    await f.helper.close();
    expect(f.counts()).toEqual({ opened: 1, closed: 1 });
  });
});

it("does not start another session after shutdown while a look is pending", async () => {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture(async () => {
    start();
    await pending;
  });
  const first = f.ask("first");
  await started;
  const next = f.ask("queued");
  await f.helper.close();
  release();
  await first;
  await expect(next).rejects.toThrow(/closed/);
  expect(f.counts()).toEqual({ opened: 1, closed: 1 });
});
