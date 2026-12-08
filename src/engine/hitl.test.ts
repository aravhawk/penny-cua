import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE, type Question, type Task, type TaskEventBody } from "../types.js";
import { HitlBroker, QuestionCancelledError, QuestionTimeoutError, validateAnswer, type HitlHost } from "./hitl.js";

function setup(timeoutSec = 60) {
  const task: Task = { id: "task_1", spec: { prompt: "p" }, status: "running", agent: "a", createdAt: "x", usage: { ...EMPTY_USAGE } };
  const events: TaskEventBody[] = [];
  const asked: Question[] = [];
  const waited: number[] = [];
  const host: HitlHost = {
    getTask: (id) => (id === task.id ? task : undefined),
    update: (_id, mutate) => {
      mutate(task);
      return task;
    },
    emit: (_id, body) => void events.push(body),
    onQuestion: (_t, q) => void asked.push(q),
    screenshot: async () => "art_shot",
    waited: (_id, ms) => void waited.push(ms),
  };
  return { task, events, asked, waited, host, broker: new HitlBroker(host, timeoutSec) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("HitlBroker", () => {
  it("parks the task, notifies, and resumes with the answer", async () => {
    const { task, events, asked, waited, broker } = setup();
    const pending = broker.ask("task_1", { kind: "code", prompt: "SMS code?" });
    await vi.advanceTimersByTimeAsync(0);
    expect(task.status).toBe("waiting_input");
    expect(task.pendingQuestion?.prompt).toBe("SMS code?");
    expect(asked).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(["question"]);

    await vi.advanceTimersByTimeAsync(5000);
    const updated = broker.answer("task_1", asked[0]?.id ?? "", { value: " 123456 ", by: "cli" });
    expect(updated.status).toBe("running");
    expect(task.pendingQuestion).toBeUndefined();
    await expect(pending).resolves.toEqual({ value: "123456", by: "cli" });
    expect(waited).toEqual([5000]);
    expect(events.at(-1)).toEqual({ type: "answer", questionId: asked[0]?.id, by: "cli" });
    expect(JSON.stringify(events)).not.toContain("123456");
  });

  it("times out with a typed error and returns the task to running", async () => {
    const { task, broker } = setup(30);
    const pending = broker.ask("task_1", { kind: "text", prompt: "Which one?" });
    const assertion = expect(pending).rejects.toBeInstanceOf(QuestionTimeoutError);
    await vi.advanceTimersByTimeAsync(31_000);
    await assertion;
    expect(task.status).toBe("running");
    expect(task.pendingQuestion).toBeUndefined();
    expect(broker.pendingQuestion("task_1")).toBeUndefined();
  });

  it("says so in the task's events when a question expires, and stays parked until then", async () => {
    const { task, events, broker } = setup(4 * 3600);
    const pending = broker.ask("task_1", { kind: "code", prompt: "SMS code?" });
    const assertion = expect(pending).rejects.toBeInstanceOf(QuestionTimeoutError);
    // 30 minutes (the old default) is nowhere near the end of the wait: the task is still parked.
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(task.status).toBe("waiting_input");
    expect(events.filter((e) => e.type === "log")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(4 * 3600_000);
    await assertion;
    const expiry = events.find((e) => e.type === "log");
    expect(expiry).toMatchObject({ type: "log", level: "warn" });
    expect(expiry?.type === "log" ? expiry.text : "").toMatch(/expired after 14400s without an answer.*limits\.questionTimeoutSec/);
    expect(task.status).toBe("running");
  });

  it("honours a per-question timeout and attaches a screenshot", async () => {
    const { asked, broker } = setup(600);
    const pending = broker.ask("task_1", { kind: "approval", prompt: "Tap yes", timeoutSec: 5, includeScreenshot: true });
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const q = asked[0] as Question;
    expect(q.screenshotArtifactId).toBe("art_shot");
    expect(Date.parse(q.expiresAt) - Date.parse(q.createdAt)).toBe(5000);
    await vi.advanceTimersByTimeAsync(6000);
    await expect(pending).rejects.toBeInstanceOf(QuestionTimeoutError);
  });

  it("rejects answers for the wrong question, a closed question, or after expiry", async () => {
    const { asked, broker } = setup(10);
    expect(() => broker.answer("task_1", "q_x", { value: "a" })).toThrow(/no open question/);
    expect(() => broker.answer("nope", "q_x", { value: "a" })).toThrow(/not found/);
    const pending = broker.ask("task_1", { kind: "text", prompt: "Name?" });
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => broker.answer("task_1", "q_other", { value: "a" })).toThrow(/does not match/);
    vi.setSystemTime(Date.now() + 11_000);
    expect(() => broker.answer("task_1", asked[0]?.id ?? "", { value: "a" })).toThrow(/expired/);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("serializes parallel questions for the same task", async () => {
    const { asked, broker } = setup();
    const first = broker.ask("task_1", { kind: "text", prompt: "first" });
    const second = broker.ask("task_1", { kind: "text", prompt: "second" });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked.map((q) => q.prompt)).toEqual(["first"]);
    broker.answer("task_1", asked[0]?.id ?? "", { value: "1" });
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(asked.map((q) => q.prompt)).toEqual(["first", "second"]);
    broker.answer("task_1", asked[1]?.id ?? "", { value: "2" });
    await expect(second).resolves.toMatchObject({ value: "2" });
  });

  it("cancels the open question when the task ends", async () => {
    const { broker } = setup();
    const pending = broker.ask("task_1", { kind: "text", prompt: "x?" });
    const assertion = expect(pending).rejects.toBeInstanceOf(QuestionCancelledError);
    await vi.advanceTimersByTimeAsync(0);
    broker.cancel("task_1", "task cancelled");
    await assertion;
  });

  it("validates new questions and task state", async () => {
    const { task, broker } = setup();
    await expect(broker.ask("task_1", { kind: "choice", prompt: "pick" })).rejects.toThrow(/need options/);
    await expect(broker.ask("task_1", { kind: "payment", prompt: "pay" })).rejects.toThrow(/payment details/);
    task.status = "succeeded";
    await expect(broker.ask("task_1", { kind: "text", prompt: "late" })).rejects.toThrow(/cannot ask/);
    await expect(broker.ask("missing", { kind: "text", prompt: "x" })).rejects.toThrow(/not found/);
  });
});

describe("validateAnswer", () => {
  const base = { id: "q", taskId: "t", prompt: "p", createdAt: "2026-01-01T00:00:00Z", expiresAt: "2999-01-01T00:00:00Z" };
  it("normalizes choices case-insensitively and rejects others", () => {
    const q: Question = { ...base, kind: "choice", options: ["Red", "Blue"] };
    expect(validateAnswer(q, { value: "blue" }).value).toBe("Blue");
    expect(() => validateAnswer(q, { value: "green" })).toThrow(/must be one of: Red, Blue/);
  });
  it("restricts approval and payment values", () => {
    expect(validateAnswer({ ...base, kind: "approval" }, { value: "DONE" }).value).toBe("done");
    expect(() => validateAnswer({ ...base, kind: "approval" }, { value: "maybe" })).toThrow(/done, cannot/);
    expect(validateAnswer({ ...base, kind: "payment" }, { value: "approved" }).value).toBe("approved");
    expect(() => validateAnswer({ ...base, kind: "payment" }, { value: "done" })).toThrow();
  });
  it("rejects empty and oversized text", () => {
    expect(() => validateAnswer({ ...base, kind: "text" }, { value: "  " })).toThrow(/empty/);
    expect(() => validateAnswer({ ...base, kind: "text" }, { value: "x".repeat(5000) })).toThrow(/longer/);
  });
});

describe("HitlBroker withdrawn questions", () => {
  it("rejects a question whose signal aborts and returns the task to running", async () => {
    const { task, broker } = setup();
    const ac = new AbortController();
    const pending = broker.ask("task_1", { kind: "payment", prompt: "pay", payment: { amount: "1", currency: "USD" } }, { signal: ac.signal });
    const assertion = expect(pending).rejects.toBeInstanceOf(QuestionCancelledError);
    await vi.advanceTimersByTimeAsync(0);
    expect(task.status).toBe("waiting_input");
    ac.abort();
    await assertion;
    expect(task.status).toBe("running");
    expect(task.pendingQuestion).toBeUndefined();
    expect(broker.pendingQuestion("task_1")).toBeUndefined();
  });

  it("does not open a question when the signal is already aborted, and lets the next one through", async () => {
    const { asked, broker } = setup();
    const ac = new AbortController();
    ac.abort();
    await expect(broker.ask("task_1", { kind: "text", prompt: "never" }, { signal: ac.signal })).rejects.toBeInstanceOf(QuestionCancelledError);
    expect(asked).toHaveLength(0);
    const next = broker.ask("task_1", { kind: "text", prompt: "later" });
    await vi.advanceTimersByTimeAsync(0);
    broker.answer("task_1", asked[0]?.id ?? "", { value: "ok" });
    await expect(next).resolves.toEqual({ value: "ok" });
  });

  it("ignores an abort that arrives after the answer", async () => {
    const { asked, broker } = setup();
    const ac = new AbortController();
    const pending = broker.ask("task_1", { kind: "text", prompt: "x" }, { signal: ac.signal });
    await vi.advanceTimersByTimeAsync(0);
    broker.answer("task_1", asked[0]?.id ?? "", { value: "fine" });
    ac.abort();
    await expect(pending).resolves.toEqual({ value: "fine" });
  });
});

describe("HitlBroker while the screenshot is being captured", () => {
  function slowScreenshot() {
    const ctx = setup();
    let finish: (id: string) => void = () => undefined;
    ctx.host.screenshot = () => new Promise<string>((resolve) => (finish = resolve));
    return { ...ctx, finish: () => finish("art_shot") };
  }

  it("does not open a question that was withdrawn during the capture", async () => {
    const { task, asked, broker, finish } = slowScreenshot();
    const ac = new AbortController();
    const pending = broker.ask("task_1", { kind: "payment", prompt: "pay", payment: { amount: "1", currency: "USD" }, includeScreenshot: true }, { signal: ac.signal });
    const assertion = expect(pending).rejects.toBeInstanceOf(QuestionCancelledError);
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    finish();
    await assertion;
    expect(asked).toHaveLength(0);
    expect(task.status).toBe("running");
    expect(broker.pendingQuestion("task_1")).toBeUndefined();
  });

  it("does not park a task that ended during the capture", async () => {
    const { task, asked, broker, finish } = slowScreenshot();
    const pending = broker.ask("task_1", { kind: "text", prompt: "which?", includeScreenshot: true });
    const assertion = expect(pending).rejects.toThrow(/task is cancelled/);
    await vi.advanceTimersByTimeAsync(0);
    task.status = "cancelled";
    finish();
    await assertion;
    expect(asked).toHaveLength(0);
    expect(task.status).toBe("cancelled");
    expect(task.pendingQuestion).toBeUndefined();
  });
});

describe("HitlBroker with a timeout longer than a timer can hold", () => {
  it("keeps the question open instead of expiring it after a millisecond", async () => {
    const { task, broker } = setup(30 * 86_400);
    const pending = broker.ask("task_1", { kind: "text", prompt: "take your time" });
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(task.status).toBe("waiting_input");
    expect(broker.pendingQuestion("task_1")?.prompt).toBe("take your time");
    broker.cancel("task_1", "done");
  });
});
