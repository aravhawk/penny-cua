import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, FakeDriver, type Harness } from "../../tests/helpers/engine-harness.js";
import { fakeBrowserMcpSpec } from "../../tests/helpers/fake-browser-mcp.js";
import { configSchema } from "../config/schema.js";
import { silentLogger } from "../util/logger.js";
import type { BrowserEnvironment, BrowserFactory } from "./deps.js";
import { BrowserParking } from "./parking.js";

/**
 * Regression: a task continued with resumeFrom, or one whose ask_human sat unanswered for 30 minutes, came back
 * to about:blank. Cookies survived in the profile, but the URL, the tab and the page state were gone, because the
 * browser was closed at the end of every task, a continuation got a new browser session, and agent-browser's
 * 30-minute idle timeout closed the browser under a parked question.
 */
const harnesses: Harness[] = [];
function harness(...args: Parameters<typeof createHarness>): Harness {
  const h = createHarness(...args);
  harnesses.push(h);
  return h;
}
afterEach(async () => {
  vi.useRealTimers();
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

/** A browser whose page URL a test can set; records open() and url() calls. */
class PageDriver extends FakeDriver {
  page = "about:blank";
  urlReads = 0;
  override async url(): Promise<string> {
    this.urlReads += 1;
    return this.page;
  }
  async open(url: string): Promise<void> {
    this.calls.push({ method: "open", args: [url] });
    this.page = url;
  }
}

interface Launch {
  taskId: string;
  session: string | undefined;
  driver: PageDriver;
  cleanups: number;
  detaches: number;
}

/** A browser factory that hands out one PageDriver per launch and records how each browser ends. */
function recordingFactory(pageFor: (taskId: string) => string = () => "about:blank"): { factory: BrowserFactory; launches: Launch[] } {
  const launches: Launch[] = [];
  const factory: BrowserFactory = async (ctx) => {
    const launch: Launch = { taskId: ctx.taskId, session: ctx.session, driver: new PageDriver(), cleanups: 0, detaches: 0 };
    launch.driver.page = pageFor(ctx.taskId);
    launches.push(launch);
    return {
      driver: launch.driver,
      mcpServers: [fakeBrowserMcpSpec()],
      headless: true,
      cleanup: async () => void (launch.cleanups += 1),
      detach: async () => void (launch.detaches += 1),
    };
  };
  return { factory, launches };
}

const finish = (summary: string) => ({ call: "penny.finish_task", args: { outcome: "success", summary } });
const shopUrl = "https://shop.example.test/cart?step=2";

function env(): BrowserEnvironment & { cleanups: number; detaches: number } {
  const e = {
    driver: new FakeDriver(),
    mcpServers: [],
    cleanups: 0,
    detaches: 0,
    cleanup: async () => void (e.cleanups += 1),
    detach: async () => void (e.detaches += 1),
  };
  return e;
}

describe("BrowserParking", () => {
  it("hands a parked browser over to the task that continues its session, without closing it", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    const a = env();
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    expect(parking.parkedTask("default")).toBe("task_a");
    expect(await parking.claim("default", "pc-task_a")).toBe(true);
    expect(a).toMatchObject({ cleanups: 0, detaches: 1 });
    expect(parking.parkedTask("default")).toBeUndefined();
  });

  it("closes a parked browser when another session needs its profile, and leaves other profiles alone", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    const a = env();
    const b = env();
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    await parking.park("work", { taskId: "task_b", session: "pc-task_b", env: b });
    expect(await parking.claim("default", "pc-task_c")).toBe(false);
    expect(a).toMatchObject({ cleanups: 1, detaches: 0 });
    expect(b.cleanups).toBe(0);
    await parking.closeAll();
    expect(b.cleanups).toBe(1);
  });

  it("tracks which sessions running tasks hold", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    expect(parking.inUse("pc-task_a")).toBe(false);
    await parking.claim("default", "pc-task_a");
    expect(parking.inUse("pc-task_a")).toBe(true);
    parking.done("pc-task_a");
    expect(parking.inUse("pc-task_a")).toBe(false);
  });

  it("never closes a session a continuation on another profile took over", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    const a = env();
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    expect(await parking.claim("work", "pc-task_a")).toBe(false);
    expect(a).toMatchObject({ cleanups: 0, detaches: 1 });
    await parking.closeAll();
    expect(a.cleanups).toBe(0);
  });

  it("closes a parked browser once browser.parkSec runs out, and at once when parking is off", async () => {
    vi.useFakeTimers();
    const parking = new BrowserParking(1_000, silentLogger);
    const a = env();
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    await vi.advanceTimersByTimeAsync(999);
    expect(a.cleanups).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(a.cleanups).toBe(1);
    expect(parking.parkedTask("default")).toBeUndefined();

    const off = new BrowserParking(0, silentLogger);
    const b = env();
    await off.park("default", { taskId: "task_b", session: "pc-task_b", env: b });
    expect(b.cleanups).toBe(1);
  });
});

describe("browser across resumeFrom", () => {
  it("keeps the first task's browser open and continues in the same browser session", async () => {
    const { factory, launches } = recordingFactory(() => shopUrl);
    const h = harness({ script: { turns: [[finish("first")], [finish("second")]] }, deps: { browserFactory: factory } });
    const first = await h.run({ prompt: "Fill the cart" });
    expect(first.status).toBe("succeeded");
    expect(launches[0]).toMatchObject({ cleanups: 0, detaches: 0 });

    const second = await h.run({ prompt: "Now check out", resumeFrom: first.id });
    expect(second.status).toBe("succeeded");
    expect(launches).toHaveLength(2);
    // Same agent-browser session: the continuation attaches to the browser the first task left open.
    expect(launches[1]?.session).toBe(launches[0]?.session);
    expect(launches[1]?.session).toBe(`pc-${first.id}`);
    expect(launches[0]).toMatchObject({ cleanups: 0, detaches: 1 });
    // The page was still there, so nothing was reopened.
    expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
  });

  it("chains the session through several continuations, and an unrelated task on the profile closes the parked browser", async () => {
    const { factory, launches } = recordingFactory(() => shopUrl);
    const h = harness({ script: { turns: [[finish("1")], [finish("2")], [finish("3")], [finish("4")]] }, deps: { browserFactory: factory } });
    const one = await h.run();
    const two = await h.run({ resumeFrom: one.id });
    await h.run({ resumeFrom: two.id });
    expect(launches.map((l) => l.session)).toEqual([`pc-${one.id}`, `pc-${one.id}`, `pc-${one.id}`]);
    const other = await h.run({ prompt: "Something else" });
    expect(launches[3]?.session).toBe(`pc-${other.id}`);
    expect(launches[2]).toMatchObject({ cleanups: 1, detaches: 0 });
  });

  it("reopens the page the earlier task stopped on when the continuation gets a fresh browser", async () => {
    const { factory, launches } = recordingFactory(() => (launches.length === 0 ? shopUrl : "about:blank"));
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("first")], [finish("second")]] }, deps: { browserFactory: factory } });
    const first = await h.run();
    expect(launches[0]?.cleanups).toBe(1);
    const second = await h.run({ prompt: "Continue", resumeFrom: first.id });
    expect(second.status).toBe("succeeded");
    expect(launches[1]?.driver.calls).toContainEqual({ method: "open", args: [shopUrl] });
    const events = [];
    for await (const e of h.engine.events(second.id)) events.push(e);
    expect(events.some((e) => e.type === "log" && e.text.includes("reopened https://shop.example.test/cart"))).toBe(true);
  });

  it("does not reopen an earlier page that the continuation's allowedDomains forbid", async () => {
    const { factory, launches } = recordingFactory(() => (launches.length === 0 ? shopUrl : "about:blank"));
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("first")], [finish("second")]] }, deps: { browserFactory: factory } });
    const first = await h.run();
    await h.run({ resumeFrom: first.id, allowedDomains: ["bank.example.test"] });
    expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
  });
});

describe("browser while a question is parked", () => {
  it("keeps the browser awake while ask_human waits, so agent-browser's idle timeout cannot reset it", async () => {
    const { factory, launches } = recordingFactory(() => shopUrl);
    const h = harness({
      script: { turns: [[{ call: "penny.ask_human", args: { kind: "code", prompt: "Enter the SMS code" } }, finish("done")]] },
      deps: { browserFactory: factory, browserKeepAliveMs: 200 },
    });
    const started = await h.engine.startTask({ prompt: "Log in" });
    const waiting = await h.engine.waitTask(started.id, { until: "done_or_question", timeoutMs: 30_000 });
    expect(waiting.status).toBe("waiting_input");
    const before = launches[0]?.driver.urlReads ?? 0;
    await new Promise((r) => setTimeout(r, 2_500));
    expect((launches[0]?.driver.urlReads ?? 0) - before).toBeGreaterThanOrEqual(2);
    await h.engine.answerQuestion(started.id, waiting.pendingQuestion?.id ?? "", { value: "123456" });
    expect((await h.engine.waitTask(started.id, { timeoutMs: 30_000 })).status).toBe("succeeded");
  });

  it("waits four hours for an answer by default, and parks a finished task's browser for 30 minutes", () => {
    const config = configSchema.parse({});
    expect(config.limits.questionTimeoutSec).toBe(14_400);
    expect(config.browser.parkSec).toBe(1_800);
    expect(configSchema.parse({ limits: { questionTimeoutSec: 86_400 }, browser: { parkSec: 0 } })).toMatchObject({ limits: { questionTimeoutSec: 86_400 }, browser: { parkSec: 0 } });
    expect(configSchema.safeParse({ browser: { parkSec: -1 } }).success).toBe(false);
  });
});
