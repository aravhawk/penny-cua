import { execFileSync } from "node:child_process";
import { readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../../tests/helpers/engine-harness.js";
import { EMPTY_USAGE, type Answer, type Notifier, type Question, type Task } from "../types.js";
import { SecretRedactor } from "../util/redact.js";
import { TaskStore } from "./store.js";
import { EngineBusyError, daemonClient, daemonRunning } from "./control.js";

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

const seed = (h: Harness, id: string, status: Task["status"], extra: Partial<Task> = {}): TaskStore => {
  const store = new TaskStore(join(h.home, "tasks"), new SecretRedactor());
  store.save({ id, spec: { prompt: "seeded task" }, status, agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE }, ...extra });
  return store;
};

describe("crash recovery", () => {
  it("releases both listeners when loading a running task fails during startup", async () => {
    const h = harness({ script: { turns: [] } });
    const store = seed(h, "task_run", "running");
    writeFileSync(join(store.taskDir("task_run"), "session.json"), "{");
    await expect(h.engine.start()).rejects.toBeInstanceOf(SyntaxError);
    expect(await daemonRunning(join(h.home, "run"))).toBe(false);
    expect(() => h.engine.rpc.endpoint).toThrow(/not started/);
  });

  it("stops waiting after the shutdown deadline even if browser setup never settles", async () => {
    let release!: () => void;
    const blocked = new Promise<never>((_, reject) => {
      release = () => reject(new Error("browser setup stopped"));
    });
    const h = harness({ script: { turns: [] }, deps: { browserFactory: () => blocked } });
    await h.engine.startTask({ prompt: "x" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stopping = h.engine.shutdown();
      await vi.advanceTimersByTimeAsync(3500);
      await stopping;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      release();
    }
  });

  it("fails tasks that were running or waiting when the daemon died, with a note", async () => {
    const h = harness({ script: { turns: [] } });
    seed(h, "task_run", "running", { startedAt: new Date().toISOString() });
    seed(h, "task_wait", "waiting_input", { pendingQuestion: { id: "q", taskId: "task_wait", kind: "text", prompt: "?", createdAt: "", expiresAt: "" } });
    await h.engine.start();
    const running = await h.engine.getTask("task_run");
    const waiting = await h.engine.getTask("task_wait");
    expect(running).toMatchObject({ status: "failed", error: "daemon restarted while the task was running" });
    expect(waiting).toMatchObject({ status: "failed", error: "daemon restarted while waiting for input" });
    expect(waiting?.pendingQuestion).toBeUndefined();
    expect(running?.finishedAt).toBeDefined();
    const events: string[] = [];
    for await (const e of h.engine.events("task_run")) if (e.type === "status") events.push(e.status);
    expect(events).toEqual(["failed"]);
  });

  it("re-queues a resumable task and continues the saved session once", async () => {
    const h = harness({ script: { caps: { loadSession: true }, turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "resumed fine" } }]] } });
    const store = seed(h, "task_res", "waiting_input", { sessionId: "mock-session-old", pendingQuestion: { id: "q", taskId: "task_res", kind: "code", prompt: "SMS code?", createdAt: "", expiresAt: "" } });
    store.writeRuntime("task_res", { sessionId: "mock-session-old", agent: "mock", sessionCwd: join(h.home, "tasks", "task_res"), resumable: true });
    await h.engine.start();
    const done = await h.engine.waitTask("task_res", { timeoutMs: 60_000 });
    expect(done.status).toBe("succeeded");
    const log = h.mockLog();
    expect(log.find((e) => e.type === "session/load")).toMatchObject({ sessionId: "mock-session-old" });
    const prompt = String(log.find((e) => e.type === "prompt")?.["text"]);
    expect(prompt).toContain("daemon restarted");
    expect(prompt).toContain("SMS code?");
    expect(store.readRuntime("task_res").recoveries).toBe(1);
  });

  it("stops resuming a task after three restarts", async () => {
    const h = harness({ script: { caps: { loadSession: true }, turns: [] } });
    const store = seed(h, "task_loop", "running");
    store.writeRuntime("task_loop", { sessionId: "s", agent: "mock", resumable: true, recoveries: 3 });
    await h.engine.start();
    expect((await h.engine.getTask("task_loop"))?.status).toBe("failed");
  });

  it("keeps queued tasks queued and runs them", async () => {
    const h = harness({ script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] } });
    seed(h, "task_q", "queued");
    await h.engine.start();
    expect((await h.engine.waitTask("task_q", { timeoutMs: 60_000 })).status).toBe("succeeded");
  });

  it("shutdown leaves a running task recoverable by the next engine", async () => {
    const first = harness({ script: { turns: [[{ hang: true }]] } });
    const started = await first.engine.startTask({ prompt: "x" });
    await first.engine.waitTask(started.id, { timeoutMs: 2000 });
    await first.engine.shutdown();
    const onDisk = JSON.parse(readFileSync(join(first.home, "tasks", started.id, "task.json"), "utf8")) as Task;
    expect(onDisk.status).toBe("running");

    const second = harness({ script: { turns: [] }, home: first.home });
    await second.engine.start();
    expect((await second.engine.getTask(started.id))?.status).toBe("failed");
  });
});

describe("one engine per state directory", () => {
  it("does not recover tasks when it cannot acquire the control socket", async () => {
    const h = harness({ script: { turns: [] } });
    const store = seed(h, "task_run", "running");
    rmdirSync(join(h.home, "run"));
    await expect(h.engine.start()).rejects.toMatchObject({ syscall: "listen", address: join(h.home, "run", "control.sock") });
    expect(store.get("task_run")?.status).toBe("running");
  });

  it("reclaims an abandoned socket without letting two starters replace each other", async () => {
    const first = harness({ script: { turns: [] } });
    const second = harness({ script: { turns: [] }, home: first.home });
    const run = join(first.home, "run");
    execFileSync(process.execPath, ["-e", "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", join(run, "control.sock")]);
    const results = await Promise.allSettled([first.engine.start(), second.engine.start()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(EngineBusyError);
    expect(await daemonRunning(run)).toBe(true);
  });

  it("allows exactly one of two simultaneous starts on an empty run directory", async () => {
    const first = harness({ script: { turns: [] } });
    const second = harness({ script: { turns: [] }, home: first.home });
    const results = await Promise.allSettled([first.engine.start(), second.engine.start()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(EngineBusyError);
    expect(await daemonRunning(join(first.home, "run"))).toBe(true);
  });

  it("does not unlink a successor's control socket on repeated shutdown", async () => {
    const first = harness({ script: { turns: [] } });
    await first.engine.start();
    await first.stop();
    const second = harness({ script: { turns: [] }, home: first.home });
    await second.engine.start();
    await first.stop();
    expect(await daemonRunning(join(first.home, "run"))).toBe(true);
  });

  it("refuses a second engine while the first runs, and leaves its running task alone", async () => {
    const first = harness({ script: { turns: [[{ hang: true }]] } });
    const started = await first.engine.startTask({ prompt: "x" });
    await first.engine.waitTask(started.id, { timeoutMs: 1500 });
    const second = harness({ script: { turns: [] }, home: first.home });
    await expect(second.engine.start()).rejects.toBeInstanceOf(EngineBusyError);
    expect((await first.engine.getTask(started.id))?.status).toBe("running");
    expect(await daemonRunning(join(first.home, "run"))).toBe(true);
  });

  it("lets the CLI hand a task to the running engine and follow it to the end", async () => {
    const h = harness({ script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "done remotely" } }]] } });
    await h.engine.start();
    const client = daemonClient(join(h.home, "run"), join(h.home, "tasks"), 50);
    const task = await client.startTask({ prompt: "x" });
    expect(task.clientId).toBe("cli");
    const statuses: string[] = [];
    for await (const event of client.events(task.id)) if (event.type === "status") statuses.push(event.status);
    expect(statuses.at(-1)).toBe("succeeded");
    expect((await client.waitTask(task.id, { timeoutMs: 1000 })).result?.summary).toBe("done remotely");
  });
});

describe("callback secrets across a restart", () => {
  it("signs the webhook of a task queued before the restart with its real secret", async () => {
    const hooks: Array<{ event: string; secret?: string }> = [];
    const h = harness({
      script: { turns: [[{ call: "penny.report_progress", args: { message: "secret is cb-secret-value" } }, { call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] },
      deps: { webhook: { send: async (t, event) => void hooks.push({ event, secret: t.spec.callbackSecret }) } },
    });
    const redactor = new SecretRedactor();
    redactor.add("cb-secret-value");
    new TaskStore(join(h.home, "tasks"), redactor).save({ id: "task_cb", spec: { prompt: "x", callbackUrl: "https://example.com/hook", callbackSecret: "cb-secret-value" }, status: "queued", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } });
    await h.engine.start();
    const done = await h.engine.waitTask("task_cb", { timeoutMs: 60_000 });
    expect(done.status).toBe("succeeded");
    expect(done.spec.callbackSecret).toBeUndefined();
    await new Promise((r) => setTimeout(r, 50));
    expect(hooks).toEqual([{ event: "task.finished", secret: "cb-secret-value" }]);
    expect(readFileSync(join(h.home, "tasks", "task_cb", "events.jsonl"), "utf8")).not.toContain("cb-secret-value");
  });
});

describe("scheduling", () => {
  const peak = new Date("2026-03-02T02:00:00Z");
  const schedule = (mode: "off" | "hint" | "defer", maxDelaySec = 6 * 3600) => ({ schedule: { offPeak: { mode, maxDelaySec } } });

  it("defers off_peak tasks to the next off-peak window", async () => {
    const h = harness({ script: { turns: [] }, config: schedule("defer"), deps: { now: () => peak } });
    const task = await h.engine.startTask({ prompt: "x", scheduleHint: "off_peak" });
    expect(task.status).toBe("queued");
    expect(task.notBefore).toBe("2026-03-02T04:00:00.000Z");
    await new Promise((r) => setTimeout(r, 400));
    expect((await h.engine.getTask(task.id))?.status).toBe("queued");
    expect(h.mockLog()).toHaveLength(0);
    await h.engine.cancelTask(task.id);
  });

  it("bounds the deferral by maxDelaySec", async () => {
    const h = harness({ script: { turns: [] }, config: schedule("defer", 600), deps: { now: () => peak } });
    const task = await h.engine.startTask({ prompt: "x", scheduleHint: "off_peak" });
    expect(task.notBefore).toBe("2026-03-02T02:10:00.000Z");
    await h.engine.cancelTask(task.id);
  });

  it("only hints in hint mode and starts immediately", async () => {
    const h = harness({ script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] }, config: schedule("hint"), deps: { now: () => peak } });
    const task = await h.engine.startTask({ prompt: "x", scheduleHint: "off_peak" });
    expect(task.notBefore).toBeUndefined();
    const done = await h.engine.waitTask(task.id, { timeoutMs: 60_000 });
    expect(done.status).toBe("succeeded");
    const logs: string[] = [];
    for await (const e of h.engine.events(task.id)) if (e.type === "log") logs.push(e.text);
    expect(logs.some((l) => l.includes("Peak pricing window now") && l.includes("Next off-peak"))).toBe(true);
  });

  it("ignores the hint outside peak hours and when not requested", async () => {
    const h = harness({ script: { turns: [] }, config: schedule("defer"), deps: { now: () => new Date("2026-03-02T12:00:00Z") } });
    const task = await h.engine.startTask({ prompt: "x", scheduleHint: "off_peak" });
    expect(task.notBefore).toBeUndefined();
    await h.engine.cancelTask(task.id);
    const h2 = harness({ script: { turns: [] }, config: schedule("defer"), deps: { now: () => peak } });
    const t2 = await h2.engine.startTask({ prompt: "x" });
    expect(t2.notBefore).toBeUndefined();
    await h2.engine.cancelTask(t2.id);
  });
});

describe("notifications", () => {
  it("fans questions and results out to notifiers and the webhook, and accepts answers from a notifier", async () => {
    const asked: Question[] = [];
    const done: Task[] = [];
    let answerFromNotifier: ((taskId: string, questionId: string, answer: Answer) => Promise<void>) | undefined;
    const notifier: Notifier = {
      name: "fake",
      notifyQuestion: async (_t, q) => void asked.push(q),
      notifyDone: async (t) => void done.push(t),
      start: async (cb) => void (answerFromNotifier = cb),
      stop: async () => undefined,
    };
    const hooks: Array<{ event: string; secret?: string; question?: string }> = [];
    const h = harness({
      script: { turns: [[{ call: "penny.ask_human", args: { kind: "choice", prompt: "Which?", options: ["A", "B"] } }, { call: "penny.finish_task", args: { outcome: "success", summary: "picked" } }]] },
      notifiers: [notifier],
      deps: { webhook: { send: async (t, event, extra) => void hooks.push({ event, secret: t.spec.callbackSecret, question: extra?.question?.prompt }) } },
    });
    const started = await h.engine.startTask({ prompt: "x", callbackUrl: "https://example.com/hook", callbackSecret: "cb-secret-value" });
    expect(started.spec.callbackSecret).toBeUndefined();
    const waiting = await h.engine.waitTask(started.id, { until: "done_or_question", timeoutMs: 30_000 });
    expect(waiting.spec.callbackSecret).toBeUndefined();
    await new Promise((r) => setTimeout(r, 50));
    expect(asked).toHaveLength(1);
    await answerFromNotifier?.(started.id, asked[0]?.id ?? "", { value: "b", by: "fake:1" });
    const finished = await h.engine.waitTask(started.id, { timeoutMs: 30_000 });
    expect(finished.status).toBe("succeeded");
    await new Promise((r) => setTimeout(r, 50));
    expect(done.map((t) => t.id)).toEqual([started.id]);
    expect(done[0]?.spec.callbackSecret).toBeUndefined();
    expect(hooks).toEqual([
      { event: "task.waiting_input", secret: "cb-secret-value", question: "Which?" },
      { event: "task.finished", secret: "cb-secret-value" },
    ]);
    expect(h.mockLog().find((e) => e.type === "toolResult" && e["call"] === "penny.ask_human")?.["text"]).toBe("Answer: B");
  });
});

describe("redaction", () => {
  it("scrubs registered secrets from events, task state and API output", async () => {
    const h = harness({
      script: { turns: [[{ say: "The password is s3cr3t-pass-123 ok" }, { call: "penny.report_progress", args: { message: "typed s3cr3t-pass-123" } }, { call: "penny.finish_task", args: { outcome: "success", summary: "pw s3cr3t-pass-123", data: { leaked: "s3cr3t-pass-123" } } }]] },
    });
    const task = await h.run();
    expect(JSON.stringify(task)).not.toContain("s3cr3t-pass-123");
    const dir = join(h.home, "tasks", task.id);
    for (const f of ["task.json", "events.jsonl"]) expect(readFileSync(join(dir, f), "utf8")).not.toContain("s3cr3t-pass-123");
    for (const a of await h.engine.listArtifacts(task.id)) expect((await h.engine.readArtifact(task.id, a.id)).bytes.toString()).not.toContain("s3cr3t-pass-123");
  });
});

describe("engine API validation", () => {
  it("validates specs and unknown ids", async () => {
    const h = harness({ script: { turns: [] } });
    await expect(h.engine.startTask({ prompt: "  " })).rejects.toThrow(/prompt must not be empty/);
    await expect(h.engine.startTask({ prompt: "x", maxSteps: 0 })).rejects.toThrow(/maxSteps/);
    await expect(h.engine.startTask({ prompt: "x", agent: "nope" })).rejects.toThrow(/unknown agent/);
    await expect(h.engine.startTask({ prompt: "x", resumeFrom: "task_missing" })).rejects.toThrow(/not found/);
    await expect(h.engine.waitTask("task_missing")).rejects.toThrow(/not found/);
    await expect(h.engine.cancelTask("task_missing")).rejects.toThrow(/not found/);
    expect(await h.engine.getTask("task_missing")).toBeUndefined();
  });

  it("refuses an allowedDomains list with an entry that is not a host, rather than running the task unrestricted", async () => {
    const h = harness({ script: { turns: [] } });
    await expect(h.engine.startTask({ prompt: "x", allowedDomains: ["not a host"] })).rejects.toThrow(/allowedDomains entries must be host names/);
    await expect(h.engine.startTask({ prompt: "x", allowedDomains: ["shop.example.test", "*"] })).rejects.toThrow(/allowedDomains/);
    await expect(h.engine.startTask({ prompt: "x", allowedDomains: [""] })).rejects.toThrow(/allowedDomains/);
    await expect(h.engine.startTask({ prompt: "x", allowedDomains: "shop.example.test" as unknown as string[] })).rejects.toThrow(/allowedDomains must be a list/);
    expect(await h.engine.listTasks()).toHaveLength(0);
  });

  it("appends steering messages to queued tasks and rejects them for finished ones", async () => {
    const h = harness({ script: { turns: [[{ hang: true }]] }, config: { limits: { maxConcurrent: 1 } } });
    const first = await h.engine.startTask({ prompt: "first" });
    const second = await h.engine.startTask({ prompt: "second" });
    await h.engine.sendMessage(second.id, "and mention the date");
    expect((await h.engine.getTask(second.id))?.spec.prompt).toContain("Additional instruction: and mention the date");
    await expect(h.engine.sendMessage(second.id, "  ")).rejects.toThrow(/empty/);
    await h.engine.cancelTask(second.id);
    await expect(h.engine.sendMessage(second.id, "late")).rejects.toThrow(/already cancelled/);
    await h.engine.cancelTask(first.id);
  });

  it("lists tasks newest first with filters", async () => {
    const h = harness({ script: { turns: [[{ hang: true }]] }, config: { limits: { maxConcurrent: 1 } } });
    const a = await h.engine.startTask({ prompt: "a" }, { clientId: "c1" });
    await new Promise((r) => setTimeout(r, 5));
    const b = await h.engine.startTask({ prompt: "b" }, { clientId: "c2" });
    expect((await h.engine.listTasks()).map((t) => t.id)).toEqual([b.id, a.id]);
    expect((await h.engine.listTasks({ clientId: "c1" })).map((t) => t.id)).toEqual([a.id]);
    expect((await h.engine.listTasks({ status: ["queued"] })).map((t) => t.id)).toEqual([b.id]);
    expect(await h.engine.listTasks({ limit: 1 })).toHaveLength(1);
    await h.engine.cancelTask(b.id);
    await h.engine.cancelTask(a.id);
  });
});
