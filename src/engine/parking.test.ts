import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, FakeDriver, type Harness } from "../../tests/helpers/engine-harness.js";
import { fakeBrowserMcpSpec } from "../../tests/helpers/fake-browser-mcp.js";
import { configSchema } from "../config/schema.js";
import { silentLogger } from "../util/logger.js";
import type { BrowserEnvironment, BrowserFactory } from "./deps.js";
import { BrowserParking, resumableUrl } from "./parking.js";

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
  it("hands a parked browser over, still open, to the task that continues the task it last ran", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    const a = env();
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    expect(parking.parkedTask("default")).toBe("task_a");
    expect(await parking.take("default", { session: "pc-task_a", taskId: "task_a" })).toBe(a);
    expect(a).toMatchObject({ cleanups: 0, detaches: 0 });
    expect(parking.parkedTask("default")).toBeUndefined();
  });

  it("closes a parked browser when another task needs its profile, and leaves other profiles alone", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    const a = env();
    const b = env();
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    await parking.park("work", { taskId: "task_b", session: "pc-task_b", env: b });
    expect(await parking.take("default")).toBeUndefined();
    expect(a).toMatchObject({ cleanups: 1, detaches: 0 });
    expect(b.cleanups).toBe(0);
    await parking.closeAll();
    expect(b.cleanups).toBe(1);
  });

  it("does not hand over a browser that a different continuation of the same task ran in since", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    const b = env();
    // B continued A (same session) and parked; C now continues A, not B.
    await parking.park("default", { taskId: "task_b", session: "pc-task_a", env: b });
    expect(await parking.take("default", { session: "pc-task_a", taskId: "task_a" })).toBeUndefined();
    expect(b.cleanups).toBe(1);
  });

  it("keeps the profile busy until an expired browser has really closed", async () => {
    vi.useFakeTimers();
    const parking = new BrowserParking(1_000, silentLogger);
    let finishClose: () => void = () => undefined;
    const a = { ...env(), cleanup: () => new Promise<void>((resolve) => (finishClose = resolve)) };
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    await vi.advanceTimersByTimeAsync(1_001);
    let taken = false;
    const take = parking.take("default", { session: "pc-task_a", taskId: "task_a" }).then((got) => {
      taken = true;
      return got;
    });
    let closedAll = false;
    const all = parking.closeAll().then(() => (closedAll = true));
    await vi.advanceTimersByTimeAsync(50);
    expect(taken).toBe(false);
    expect(closedAll).toBe(false);
    finishClose();
    expect(await take).toBeUndefined();
    await all;
    expect(closedAll).toBe(true);
  });

  it("keeps the profile held when closing a browser fails, until a retry confirms it closed", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    let failures = 2;
    const a = Object.assign(env(), {
      cleanup: async () => {
        a.cleanups += 1;
        if (failures-- > 0) throw new Error("agent_browser_close timed out");
      },
    });
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    // Another task needs the profile: the close fails, and so does the immediate check, so nothing may launch.
    await expect(parking.take("default")).rejects.toThrow(/still held by a browser that could not be closed/);
    expect(a.cleanups).toBe(1);
    // The next attempt retries the close; it fails again, so the profile is still held.
    await expect(parking.take("default")).rejects.toThrow(/could not be closed/);
    // Once a retry succeeds, the profile is free.
    await expect(parking.take("default")).resolves.toBeUndefined();
    expect(a.cleanups).toBe(3);
    await expect(parking.take("default")).resolves.toBeUndefined();
    expect(a.cleanups).toBe(3);
  });

  it("keeps the profile held when a parked browser's close fails at expiry", async () => {
    vi.useFakeTimers();
    const parking = new BrowserParking(1_000, silentLogger);
    let fail = true;
    const a = Object.assign(env(), {
      cleanup: async () => {
        a.cleanups += 1;
        if (fail) throw new Error("agent-browser reported an error");
      },
    });
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    await vi.advanceTimersByTimeAsync(1_001);
    expect(a.cleanups).toBe(1);
    fail = true;
    await expect(parking.take("default", { session: "pc-task_b", taskId: "task_b" })).rejects.toThrow(/could not be closed/);
    fail = false;
    await expect(parking.take("default")).resolves.toBeUndefined();
  });

  it("does not hand a parked browser to a continuation that asked for the other mode", async () => {
    const parking = new BrowserParking(60_000, silentLogger);
    const a = Object.assign(env(), { headless: true });
    await parking.park("default", { taskId: "task_a", session: "pc-task_a", env: a });
    expect(await parking.take("default", { session: "pc-task_a", taskId: "task_a", headless: false })).toBeUndefined();
    expect(a.cleanups).toBe(1);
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

/**
 * A browser factory that models agent-browser sessions: a session's page lives on while its browser is open (a
 * continuation that attaches to the session sees it), and closing the browser drops it.
 */
function sessionFactory(
  opts: { onLaunch?: (launch: Launch & { launchedAt: number }, pages: Map<string, string>) => void; failOn?: number; redirects?: Map<string, string>; stuckOnBlank?: boolean; closeFailsFor?: number } = {},
) {
  const pages = new Map<string, string>();
  const launches: Array<Launch & { launchedAt: number }> = [];
  const factory: BrowserFactory = async (ctx) => {
    if (opts.failOn === launches.length) {
      launches.push({ taskId: ctx.taskId, session: ctx.session, driver: new PageDriver(), cleanups: 0, detaches: 0, launchedAt: Date.now() });
      throw new Error("browser launch failed");
    }
    const session = ctx.session ?? `pc-${ctx.taskId}`;
    const driver = new (class extends PageDriver {
      override async url(): Promise<string> {
        this.urlReads += 1;
        return pages.get(session) ?? "about:blank";
      }
      override async open(url: string): Promise<void> {
        this.calls.push({ method: "open", args: [url] });
        if (url === "about:blank" && opts.stuckOnBlank) return;
        pages.set(session, opts.redirects?.get(url) ?? url);
      }
    })();
    const launch = { taskId: ctx.taskId, session: ctx.session, driver, cleanups: 0, detaches: 0, launchedAt: Date.now() };
    launches.push(launch);
    opts.onLaunch?.(launch, pages);
    return {
      driver,
      mcpServers: [fakeBrowserMcpSpec()],
      headless: ctx.spec.headless ?? true,
      cleanup: async () => {
        launch.cleanups += 1;
        if (opts.closeFailsFor === launches.indexOf(launch)) throw new Error("agent_browser_close timed out");
        pages.delete(session);
      },
      detach: async () => void (launch.detaches += 1),
    };
  };
  return { factory, launches, pages };
}

describe("browser ownership across continuations and profiles", () => {
  it("a second continuation of a task gets that task's page back, not the page a sibling continuation left", async () => {
    const checkout = "https://shop.example.test/checkout";
    const { factory, launches } = sessionFactory({
      onLaunch: (launch, pages) => {
        const session = launch.session ?? "";
        if (launches.length === 1) pages.set(session, shopUrl);
        if (launches.length === 2) pages.set(session, checkout); // B navigates on from A's page
      },
    });
    const h = harness({ script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run({ prompt: "Fill the cart" });
    const b = await h.run({ prompt: "Go to checkout", resumeFrom: a.id });
    expect(launches[0]).toMatchObject({ cleanups: 0, detaches: 1 });
    const c = await h.run({ prompt: "Instead, change the cart", resumeFrom: a.id });
    expect(c.status).toBe("succeeded");
    expect(b.status).toBe("succeeded");
    // B's browser (still on checkout) is closed instead of handed to C, and C reopens A's page.
    expect(launches[1]).toMatchObject({ cleanups: 1, detaches: 0 });
    expect(launches[2]?.driver.calls).toContainEqual({ method: "open", args: [shopUrl] });
    expect(launches[2]?.driver.calls).not.toContainEqual({ method: "open", args: [checkout] });
  });

  it("runs tasks on one profile one at a time, so a continuation cannot take over a browser its source is still closing", async () => {
    const { factory, launches } = sessionFactory({ onLaunch: (launch, pages) => void pages.set(launch.session ?? "", shopUrl) });
    const h = harness({ config: { limits: { maxConcurrent: 3 } }, script: { turns: [[{ sleep: 1500 }, finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.engine.startTask({ prompt: "First" });
    await h.engine.waitTask(a.id, { until: "done", timeoutMs: 200 });
    const c = await h.engine.startTask({ prompt: "Continue", resumeFrom: a.id });
    const d = await h.engine.startTask({ prompt: "Other profile", profile: "work" });
    const e = await h.engine.startTask({ prompt: "Unrelated, same profile" });
    expect((await h.engine.getTask(c.id))?.status).toBe("queued");
    expect((await h.engine.getTask(e.id))?.status).toBe("queued");
    const doneA = await h.engine.waitTask(a.id, { timeoutMs: 30_000 });
    const finished = new Map<string, number>();
    for (const t of [c, d, e]) {
      const done = await h.engine.waitTask(t.id, { timeoutMs: 30_000 });
      expect(done.status).toBe("succeeded");
      finished.set(t.id, Date.parse(done.finishedAt ?? ""));
    }
    const at = (id: string) => launches.find((l) => l.taskId === id)?.launchedAt ?? 0;
    // A different profile runs alongside; the same profile waits for the task before it to finish and park.
    expect(at(d.id)).toBeLessThan(Date.parse(doneA.finishedAt ?? ""));
    expect(at(c.id)).toBeGreaterThanOrEqual(Date.parse(doneA.finishedAt ?? "") - 5);
    const aLaunch = launches.find((l) => l.taskId === a.id);
    expect(aLaunch).toMatchObject({ cleanups: 0, detaches: 1 });
    expect(launches.find((l) => l.taskId === c.id)?.session).toBe(`pc-${a.id}`);
    // Never two browsers on one profile: the unrelated default-profile task waited for the continuation too.
    expect(at(e.id)).toBeGreaterThanOrEqual((finished.get(c.id) ?? 0) - 5);
  });

  it("a task refused the profile (its browser could not be closed) issues no browser command and parks nothing", async () => {
    const { factory, launches } = sessionFactory({ closeFailsFor: 0, onLaunch: (launch, pages) => void (launches.length === 1 && pages.set(launch.session ?? "", shopUrl)) });
    const h = harness({ script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    expect(a.status).toBe("succeeded");
    const b = await h.run({ prompt: "Unrelated task on the same profile" });
    expect(b.status).toBe("failed");
    expect(b.error).toMatch(/could not be closed/);
    // Not one command against the held profile (a get_url would start Chromium on it), and nothing parked.
    expect(launches[1]?.driver.urlReads).toBe(0);
    expect(launches[1]?.driver.calls).toEqual([]);
    expect(launches[1]).toMatchObject({ cleanups: 0, detaches: 1 });
    const c = await h.run({ prompt: "Another" });
    expect(c.status).toBe("failed");
    expect(launches[2]?.driver.urlReads).toBe(0);
  });

  it("keeps a parked browser tracked, never handed over or leaked, when the continuation's launch fails", async () => {
    const { factory, launches } = sessionFactory({ failOn: 1, onLaunch: (launch, pages) => void pages.set(launch.session ?? "", shopUrl) });
    const h = harness({ script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    const b = await h.run({ resumeFrom: a.id });
    expect(b.status).toBe("failed");
    expect(b.error).toContain("browser launch failed");
    expect(launches[0]).toMatchObject({ cleanups: 0, detaches: 0 });
    // Still parked, so it is closed on shutdown (or when browser.parkSec runs out).
    await h.stop();
    expect(launches[0]).toMatchObject({ cleanups: 1, detaches: 0 });
  });

  for (const [first, second] of [
    [true, false],
    [false, true],
  ] as const) {
    it(`does not hand a ${first ? "headless" : "headed"} browser to a ${second ? "headless" : "headed"} continuation, so the task reports the mode it really has`, async () => {
      const { factory, launches } = sessionFactory({ onLaunch: (launch, pages) => void (launches.length === 1 && pages.set(launch.session ?? "", shopUrl)) });
      const h = harness({ config: { browser: { parkSec: 600 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
      const a = await h.run({ headless: first });
      const b = await h.run({ resumeFrom: a.id, headless: second });
      expect(b.status).toBe("succeeded");
      // The parked browser is closed, not detached; the continuation opens a browser in its own mode and reopens A's page.
      expect(launches[0]).toMatchObject({ cleanups: 1, detaches: 0 });
      expect(launches[1]?.driver.calls).toContainEqual({ method: "open", args: [shopUrl] });
      const same = await h.run({ resumeFrom: b.id, headless: second });
      expect(same.status).toBe("succeeded");
      expect(launches[1]).toMatchObject({ cleanups: 0, detaches: 1 });
    });
  }

  it("does not leave the browser on a forbidden page a restored URL now redirects to", async () => {
    const evil = "https://evil.example.invalid/landing";
    const { factory, launches } = sessionFactory({ redirects: new Map([[shopUrl, evil]]), onLaunch: (launch, p) => void (launches.length === 1 && p.set(launch.session ?? "", shopUrl)) });
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    const b = await h.run({ resumeFrom: a.id, allowedDomains: ["shop.example.test"] });
    expect(b.status).toBe("succeeded");
    expect(launches[1]?.driver.calls.filter((c) => c.method === "open").map((c) => c.args[0])).toEqual([shopUrl, "about:blank"]);
    const events = [];
    for await (const e of h.engine.events(b.id)) events.push(e);
    expect(events.some((e) => e.type === "log" && e.text.includes("outside this task's allowedDomains; opened a blank page"))).toBe(true);
  });

  it("fails the task, before the agent starts, when it cannot move the browser off a forbidden page", async () => {
    const evil = "https://evil.example.invalid/landing";
    const { factory, launches } = sessionFactory({ stuckOnBlank: true, redirects: new Map([[shopUrl, evil]]), onLaunch: (launch, p) => void (launches.length === 1 && p.set(launch.session ?? "", shopUrl)) });
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    const promptsBefore = h.mockLog().filter((e) => e.type === "prompt").length;
    const b = await h.run({ resumeFrom: a.id, allowedDomains: ["shop.example.test"] });
    expect(b.status).toBe("failed");
    expect(b.error).toMatch(/outside this task's allowedDomains and could not be moved off it/);
    expect(h.mockLog().filter((e) => e.type === "prompt").length).toBe(promptsBefore);
  });

  it("takes over a browser whose page this task's allowedDomains forbid, and blanks it first", async () => {
    const { factory, launches, pages } = sessionFactory({ onLaunch: (launch, p) => void (launches.length === 1 && p.set(launch.session ?? "", shopUrl)) });
    const h = harness({ script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    const b = await h.run({ resumeFrom: a.id, allowedDomains: ["bank.example.test"] });
    expect(b.status).toBe("succeeded");
    expect(launches[1]?.driver.calls).toContainEqual({ method: "open", args: ["about:blank"] });
    expect(pages.get(`pc-${a.id}`)).toBe("about:blank");
  });
});

describe("allowedDomains before the agent starts", () => {
  it("moves a browser off a forbidden page even when nothing was taken over or restored (a crashed daemon's leftover browser)", async () => {
    // The session's browser outlived a crashed daemon and still shows a page this task forbids.
    const { factory, launches } = sessionFactory({ onLaunch: (launch, p) => void p.set(launch.session ?? "", "https://evil.example.invalid/left-open") });
    const h = harness({ script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const task = await h.run({ allowedDomains: ["shop.example.test"], startUrl: "https://shop.example.test/" });
    expect(task.status).toBe("succeeded");
    expect(launches[0]?.driver.calls).toContainEqual({ method: "open", args: ["about:blank"] });
  });
});

describe("the page kept for a continuation", () => {
  // Synthetic, assembled at runtime; nothing here is a real credential.
  const fakeToken = ["placeholder", "value", "0000"].join("-");

  it("keeps plain page addresses", () => {
    const redact = (t: string) => t;
    for (const url of [shopUrl, "https://shop.example.test/orders/123e4567-e89b-12d3-a456-426614174000", "https://shop.example.test/search?q=shoes&page=2#reviews", "https://shop.example.test/app#/cart/items", "https://shop.example.test/blog/authors", "https://shop.example.test/docs#section-2", "https://shop.example.test/docs#Getting_Started"]) expect(resumableUrl(url, redact), url).toBe(url);
  });

  it("keeps readable anchors, hash routes and ordinary query parameters", () => {
    const redact = (t: string) => t;
    for (const url of [
      "https://shop.example.test/docs#reviews",
      "https://shop.example.test/docs#FAQ",
      "https://shop.example.test/docs#camelCaseHeading",
      "https://shop.example.test/docs#Getting_Started_With_The_Shop",
      "https://shop.example.test/app#!/cart/items",
      "https://shop.example.test/p?utm_source=newsletter&utm_campaign=spring_sale",
      "https://shop.example.test/search?q=running+shoes&sort=price_low_to_high",
      "https://shop.example.test/search?q=best+running+shoes+for+trail+days",
      "https://shop.example.test/app#/cart/items",
      "https://shop.example.test/app#!/cart/items?page=2",
      "https://shop.example.test/app#tab=reviews",
      "https://shop.example.test/docs#iPhone",
      "https://shop.example.test/blog/2024-year-in-review",
      "https://shop.example.test/category/strengths-and-weaknesses",
      "https://shop.example.test/products/blue-running-shoes-size-10",
      "https://shop.example.test/app#/orders/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/share/summer-holiday-photos",
      "https://shop.example.test/s/shoes",
      "https://shop.example.test/docs#internationalization",
    ]) expect(resumableUrl(url, redact), url).toBe(url);
  });

  {
    // Synthetic keys, derived at runtime from fixed public inputs.
    const sha = createHash("sha256").update("test").digest("base64");
    const md5 = createHash("md5").update("test").digest("base64");
    const slashPlus = "Ab3/xY9+Qw7LmN2pQr4sTu6vWx8yZa0bCd1eFg2hIj4=";
    const id = "a1B2c3D4e5F6g7H8i9J0";
    const short = "Zk9-xQ2_mP7vL1aB3cD5eF";
    for (const [label, url] of [
      ["a padded Base64 key (=)", `https://shop.example.test/share#${sha}`],
      ["a padded Base64 key (==)", `https://shop.example.test/share#${md5}`],
      ["a padded Base64 key with / and +", `https://shop.example.test/share#${slashPlus}`],
      ["a padded Base64 key followed by &view=1", `https://shop.example.test/share#${slashPlus}&view=1`],
      ["a padded Base64 key as ?<key>", `https://shop.example.test/share?${slashPlus}`],
      ["a percent-encoded padded Base64 key as ?<key>", `https://shop.example.test/share?${encodeURIComponent(sha)}`],
      ["an Excalidraw-style #json=<id>,<key>", `https://shop.example.test/#json=${id},${short}`],
      ["an Excalidraw-style #room=<id>,<key>", `https://shop.example.test/#room=${id},${short}`],
      ["a 22-character key followed by &view=1", `https://shop.example.test/share#${short}&view=1`],
      ["a 22-character key as ?<key>", `https://shop.example.test/share?${short}`],
      ["a 43-character letters-only key", "https://shop.example.test/share#AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGhIjKlMnOpQ"],
      ["a 22-character letters-only key", "https://shop.example.test/share#AbCdEfGhIjKlMnOpQrStUv"],
    ] as const) {
      it(`drops a share link with ${label}`, () => {
        expect(sha.endsWith("=") && md5.endsWith("==")).toBe(true);
        expect(resumableUrl(url, (t) => t)).toBeUndefined();
      });
    }
  }

  it("drops addresses that carry credentials or a registered secret", () => {
    const redact = (t: string) => t.replaceAll("hunter-placeholder", "[REDACTED]");
    for (const url of [
      `https://shop.example.test/verify?token=${fakeToken}`,
      `https://shop.example.test/cb#access_token=${fakeToken}`,
      `https://shop.example.test/auth/callback?code=${fakeToken}&state=x`,
      `https://user:${fakeToken}@shop.example.test/`,
      `https://shop.example.test/magic/${"a1".repeat(20)}`,
      // Sign-in and reset routes are credentials whatever their token looks like, a UUID included.
      "https://shop.example.test/magic-link/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/verify/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/reset-password/short",
      "https://shop.example.test/account?invite=123e4567-e89b-12d3-a456-426614174000",
      // A registered value percent-encoded in a query or fragment, and an email address.
      "https://shop.example.test/p?x=hunter%2Dplaceholder",
      "https://shop.example.test/p#x=hunter%2Dplaceholder",
      `https://shop.example.test/p?email=${encodeURIComponent(["someone", "example.test"].join("@"))}`,
      `https://shop.example.test/p?to=${encodeURIComponent(["someone", "example.test"].join("@"))}`,
      "https://shop.example.test/p?x=hunter-placeholder",
      "https://shop.example.test/hunter%2Dplaceholder",
      // Compound credential routes, client-side routes in the fragment, and signed keys with colons.
      "https://shop.example.test/verify-email/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/password-reset/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/accept-invite/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/email-login/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/account/acceptInvite/short",
      "https://shop.example.test/sign_in/next",
      "https://shop.example.test/app#/verify/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/app#!/reset-password?id=7",
      `https://shop.example.test/accounts/confirm-email/MTI:1aB2cD:${"x9".repeat(14)}`,
      `https://shop.example.test/files/MTI:1aB2cD:${"x9".repeat(14)}`,
      // Compounds written without a separator, in any case, and in a client-side route.
      "https://shop.example.test/resetpassword/abc123",
      "https://shop.example.test/confirmemail/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/acceptinvite/123e4567-e89b-12d3-a456-426614174000",
      "https://shop.example.test/emaillogin/abc",
      "https://shop.example.test/VERIFYEMAIL/abc",
      "https://shop.example.test/app#/acceptinvite/123e4567-e89b-12d3-a456-426614174000",
      // A share link's decryption key as a bare fragment, or as a valueless parameter.
      `https://shop.example.test/share#${"a1".repeat(22)}`,
      `https://shop.example.test/share#${"a1".repeat(22)}&view=1`,
      `https://shop.example.test/share?${"a1".repeat(22)}`,
      "https://shop.example.test/share#Zk9-xQ2_mP7vL1aB3cD5eF",
      // A session id as a matrix parameter in the path.
      "https://shop.example.test/a;jsessionid=ABC123",
      "https://shop.example.test/cart;sid=1/items",
      "file:///tmp/x",
      "javascript:void(0)",
    ]) expect(resumableUrl(url, redact), url).toBeUndefined();
  });

  it("is not saved, and not reopened, when the last page's address carries credentials", async () => {
    const magic = `https://shop.example.test/verify?token=${fakeToken}`;
    const { factory, launches } = recordingFactory(() => (launches.length === 0 ? magic : "about:blank"));
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
    expect(runtime).not.toContain(fakeToken);
    expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
    await h.run({ resumeFrom: a.id });
    expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
  });

  it("does not save or reopen a share link whose key is a bare fragment, nor name it in a reopen event", async () => {
    const key = "a1".repeat(22);
    const share = `https://shop.example.test/share#${key}`;
    const { factory, launches } = recordingFactory(() => (launches.length === 0 ? share : "about:blank"));
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
    expect(runtime).not.toContain(key);
    expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
    const b = await h.run({ resumeFrom: a.id });
    expect(b.status).toBe("succeeded");
    expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
    for (const id of [a.id, b.id]) expect(readFileSync(join(h.home, "tasks", id, "events.jsonl"), "utf8")).not.toContain(key);
  });

  {
    // Synthetic keys derived at runtime from fixed public inputs:
    // - fixture59: standard Base64 of SHA-256('fixture-59'), which starts with "/" and ends with "=".
    // - fixture11475: Base64url of the first 16 bytes of SHA-256('fixture-11475') ("jSyrQwZwjyLixzDvniadlg").
    // - testKey: Base64url of SHA-256('test'); md5: standard Base64 of MD5('test') (ends in "==").
    const fixture59 = createHash("sha256").update("fixture-59").digest("base64");
    const fixture11475 = createHash("sha256").update("fixture-11475").digest().subarray(0, 16).toString("base64url");
    const testKey = createHash("sha256").update("test").digest("base64url");
    const md5 = createHash("md5").update("test").digest("base64");
    for (const [label, url] of [
      ["a padded Base64 key that starts with / (not a hash route)", `https://shop.example.test/share#${fixture59}`],
      ["a 22-letter Base64url key with short camel-case humps", `https://shop.example.test/share#${fixture11475}`],
      ["a padded key in a hash route (#/share/<key>=)", `https://shop.example.test/#/share/${testKey}=`],
      ["a padded key in a hashbang route (#!/view/<key>=)", `https://shop.example.test/#!/view/${testKey}=`],
      ["a padded key as a path segment (/share/<key>=)", `https://shop.example.test/share/${testKey}=`],
      ["a ==-padded MD5 key in a hash route", `https://shop.example.test/#/s/${md5}`],
      ["a %3D%3D-padded MD5 key as a path segment", `https://shop.example.test/s/${encodeURIComponent(md5)}`],
      ["a bare key followed by ?view=1", "https://shop.example.test/share#Zk9-xQ2_mP7vL1aB3cD5eF?view=1"],
      ["a bare key followed by ;view=1", "https://shop.example.test/share#Zk9-xQ2_mP7vL1aB3cD5eF;view=1"],
      ["#room=<id>|<key>", "https://shop.example.test/#room=a1B2c3D4e5F6g7H8i9J0|Zk9-xQ2_mP7vL1aB3cD5eF"],
      ["a 22-letter all-lowercase key", `https://shop.example.test/share#${fixture11475.toLowerCase()}`],
      ["a 22-letter all-uppercase key", `https://shop.example.test/share#${fixture11475.toUpperCase()}`],
    ] as const) {
      it(`drops a URL with ${label}`, () => {
        expect(fixture59.startsWith("/") && fixture59.endsWith("=")).toBe(true);
        expect(fixture11475).toBe("jSyrQwZwjyLixzDvniadlg");
        expect(resumableUrl(url, (t) => t)).toBeUndefined();
      });
    }

    for (const [label, url, key] of [
      ["a /-prefixed padded Base64 fragment", `https://shop.example.test/share#${fixture59}`, fixture59.slice(1, 21)],
      ["a 22-letter Base64url fragment", `https://shop.example.test/share#${fixture11475}`, fixture11475],
      ["a padded hash-route key", `https://shop.example.test/#/share/${testKey}=`, testKey.slice(0, 20)],
      ["a padded path key", `https://shop.example.test/share/${testKey}=`, testKey.slice(0, 20)],
    ] as const) {
      it(`does not save, reopen or log ${label}`, async () => {
        const { factory, launches } = recordingFactory(() => (launches.length === 0 ? url : "about:blank"));
        const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
        const a = await h.run();
        const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
        expect(runtime).not.toContain(key);
        expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
        const b = await h.run({ resumeFrom: a.id });
        expect(b.status).toBe("succeeded");
        expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
        for (const id of [a.id, b.id]) expect(readFileSync(join(h.home, "tasks", id, "events.jsonl"), "utf8")).not.toContain(key);
      });
    }
  }

  {
    // Synthetic values: md5Fixture43 is the standard Base64 of MD5('fixture-43') ("jB+KzZ/JKa3ay7/R6CSC5w=="), whose
    // own "/" splits it into short path pieces; shareUuid is a made-up v4 UUID standing in for a bearer id.
    const md5Fixture43 = createHash("md5").update("fixture-43").digest("base64");
    const shareUuid = "3f2c1a7e-9b4d-4c6e-8a1f-2d3e4f5a6b7c";
    for (const [label, url] of [
      ["a padded Base64 key with internal slashes on /share/", `https://shop.example.test/share/${md5Fixture43}`],
      ["a padded Base64 key with internal slashes on #/share/", `https://shop.example.test/#/share/${md5Fixture43}`],
      ["a padded Base64 key with internal slashes on #!/view/", `https://shop.example.test/#!/view/${md5Fixture43}`],
      ["an unpadded slashed Base64 key on /share/", "https://shop.example.test/share/AbC9/dEf2+GhI3"],
      ["a UUID bearer id on /share/", `https://shop.example.test/share/${shareUuid}`],
      ["a UUID bearer id on #/share/", `https://shop.example.test/#/share/${shareUuid}`],
      ["a UUID bearer id on a short /s/ link", `https://shop.example.test/s/${shareUuid}`],
      ["a 22-character Base64url key that ends in a digit", "https://shop.example.test/share#HkHluntdhIopjussiKyfw7"],
    ] as const) {
      it(`drops a URL with ${label}`, () => {
        expect(md5Fixture43).toContain("/");
        expect(resumableUrl(url, (t) => t)).toBeUndefined();
      });
    }

    for (const [label, url, needle] of [
      ["a slashed padded Base64 key on /share/", `https://shop.example.test/share/${md5Fixture43}`, md5Fixture43.slice(0, 12)],
      ["a UUID bearer id on /share/", `https://shop.example.test/share/${shareUuid}`, shareUuid],
    ] as const) {
      it(`does not save, reopen or log ${label}`, async () => {
        const { factory, launches } = recordingFactory(() => (launches.length === 0 ? url : "about:blank"));
        const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
        const a = await h.run();
        const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
        expect(runtime).not.toContain(needle);
        expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
        const b = await h.run({ resumeFrom: a.id });
        expect(b.status).toBe("succeeded");
        expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
        for (const id of [a.id, b.id]) expect(readFileSync(join(h.home, "tasks", id, "events.jsonl"), "utf8")).not.toContain(needle);
      });
    }
  }

  {
    // Synthetic values: bearer is a made-up v4 UUID; unpaddedMd5 is the Base64 of MD5('fixture-43') without its
    // "==" ("jB+KzZ/JKa3ay7/R6CSC5w"), whose "+" and "/" split it into short pieces.
    const bearer = "3f2c1a7e-9b4d-4c6e-8a1f-2d3e4f5a6b7c";
    const unpaddedMd5 = createHash("md5").update("fixture-43").digest("base64").replace(/=+$/, "");
    const base = "https://shop.example.test";
    for (const [label, path] of [
      ["a UUID bearer in the hash route of a share page", `/share/#/${bearer}`],
      ["a public dashboard share link", `/public/dashboard/${bearer}`],
      ["a hyphenated share-link route", `/share-link/${bearer}`],
      ["an underscored share_link route", `/share_link/${bearer}`],
      ["a plural shares route", `/shares/${bearer}`],
      ["a shared-links route", `/shared-links/${bearer}`],
      ["a public-link route", `/public-link/${bearer}`],
      ["a plural #/shares/ hash route", `/app#/shares/${bearer}`],
      ["a hyphenated #/share-link/ hash route", `/app#/share-link/${bearer}`],
      ["an unpadded Base64 key with + and / under /files/", `/files/${unpaddedMd5}`],
      ["an unpadded Base64 key with + and / under /d/", `/d/${unpaddedMd5}`],
    ] as const) {
      it(`drops ${label}`, () => {
        expect(unpaddedMd5).toBe("jB+KzZ/JKa3ay7/R6CSC5w");
        expect(resumableUrl(base + path, (t) => t)).toBeUndefined();
      });
    }

    it("keeps a readable nested share page", () => {
      expect(resumableUrl(`${base}/share/photos/summer`, (t) => t)).toBe(`${base}/share/photos/summer`);
    });

    it("keeps readable share hash routes, public assets and paths with a readable +", () => {
      for (const path of ["/share/#/photos/summer", "/public/images/logo.png", "/tags/c++", "/search/red+shoes", "/blog/linkedin-tips", `/orders/${bearer}`, `/app#/orders/${bearer}`]) {
        expect(resumableUrl(base + path, (t) => t), path).toBe(base + path);
      }
    });

    for (const [label, path, needle] of [
      ["a UUID bearer in a share page's hash route", `/share/#/${bearer}`, bearer],
      ["a public dashboard share link", `/public/dashboard/${bearer}`, bearer],
      ["a share-link route", `/share-link/${bearer}`, bearer],
      ["an unpadded Base64 key with + and /", `/files/${unpaddedMd5}`, "JKa3ay7"],
    ] as const) {
      it(`does not save, reopen or log ${label}`, async () => {
        const url = base + path;
        const { factory, launches } = recordingFactory(() => (launches.length === 0 ? url : "about:blank"));
        const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
        const a = await h.run();
        const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
        expect(runtime).not.toContain(needle);
        expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
        const b = await h.run({ resumeFrom: a.id });
        expect(b.status).toBe("succeeded");
        expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
        for (const id of [a.id, b.id]) expect(readFileSync(join(h.home, "tasks", id, "events.jsonl"), "utf8")).not.toContain(needle);
      });
    }
  }

  {
    // Synthetic values: deadbeefUuid is a valid v4 UUID whose groups happen to read as words; md5Fixture21 is the
    // unpadded standard Base64 of MD5('fixture-21') ("ldtVC1X/fzjgdcDupYPzJA"), whose only Base64 symbol is "/";
    // dashboardUuid is a made-up v4 UUID; "red+shoes" stands in for a registered vault value.
    const deadbeefUuid = "deadbeef-cafe-4000-8000-deadbeefcafe";
    const md5Fixture21 = createHash("md5").update("fixture-21").digest("base64").replace(/=+$/, "");
    const dashboardUuid = "123e4567-e89b-42d3-a456-426614174000";
    const base = "https://shop.example.test";
    for (const [label, path] of [
      ["a UUID bearer whose groups read as words on /share/", `/share/${deadbeefUuid}`],
      ["an unpadded Base64 key split only by its own /", `/files/${md5Fixture21}`],
      ["an unpadded slashed Base64 key without +", "/files/jBxKzZ/JKa3ay7/R6CSC5w"],
      ["a public-dashboards route", `/public-dashboards/${dashboardUuid}`],
      ["a #/public_dashboard/ hash route", `/app#/public_dashboard/${dashboardUuid}`],
      ["a publicdashboard route", `/publicdashboard/${dashboardUuid}`],
    ] as const) {
      it(`drops ${label}`, () => {
        expect(md5Fixture21).toBe("ldtVC1X/fzjgdcDupYPzJA");
        expect(resumableUrl(base + path, (t) => t)).toBeUndefined();
      });
    }

    it("keeps an ordinary public record", () => {
      const url = `${base}/public/records/3f2c1a7e-9b4d-4c6e-8a1f-2d3e4f5a6b7c`;
      expect(resumableUrl(url, (t) => t)).toBe(url);
    });

    it("keeps ordinary multi-segment record paths and readable + paths", () => {
      for (const path of ["/orders/12345/items/678", "/repos/acme/widgets/commit/abc123def", "/files/a1b2c3/d4e5f6", "/search/red+shoes", "/tags/c++", `/public/dashboard-docs`, `/orders/${dashboardUuid}`]) {
        expect(resumableUrl(base + path, (t) => t), path).toBe(base + path);
      }
    });

    it("drops a path that holds a registered value with a literal +, however it is percent-encoded", () => {
      const redact = (t: string) => t.replaceAll("red+shoes", "[REDACTED]");
      expect(resumableUrl("https://fixture.test/catalog/%72ed+shoes", redact)).toBeUndefined();
      expect(resumableUrl("https://fixture.test/catalog/red%2Bshoes", redact)).toBeUndefined();
    });

    for (const [label, path, needle, secret] of [
      ["a word-like UUID bearer on /share/", `/share/${deadbeefUuid}`, deadbeefUuid, undefined],
      ["an unpadded Base64 key split by its own /", `/files/${md5Fixture21}`, "fzjgdcDupYPzJA", undefined],
      ["a public-dashboards bearer", `/public-dashboards/${dashboardUuid}`, dashboardUuid, undefined],
      ["a registered value with a literal + in the path", "/catalog/%72ed+shoes", "ed+shoes", "red+shoes"],
    ] as const) {
      it(`does not save, reopen or log ${label}`, async () => {
        const url = base + path;
        const { factory, launches } = recordingFactory(() => (launches.length === 0 ? url : "about:blank"));
        const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
        if (secret) h.redactor.add(secret);
        const a = await h.run();
        const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
        expect(runtime).not.toContain(needle);
        expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
        const b = await h.run({ resumeFrom: a.id });
        expect(b.status).toBe("succeeded");
        expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
        for (const id of [a.id, b.id]) expect(readFileSync(join(h.home, "tasks", id, "events.jsonl"), "utf8")).not.toContain(needle);
      });
    }
  }

  {
    // Synthetic keys: unpadded standard Base64 of MD5('fixture-72'), MD5('fixture-235'), MD5('fixture-325') and of the
    // first 12 bytes of SHA-256('fixture-2'); each has a "/" that splits it next to short or camel-looking pieces.
    const unpadded = (alg: string, input: string, bytes?: number): string => {
      const digest = createHash(alg).update(input).digest();
      return (bytes ? digest.subarray(0, bytes) : digest).toString("base64").replace(/=+$/, "");
    };
    const keys = [unpadded("md5", "fixture-72"), unpadded("md5", "fixture-235"), unpadded("md5", "fixture-325"), unpadded("sha256", "fixture-2", 12)];
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const base = "https://shop.example.test";
    for (const [label, path] of [
      ["a slashed key next to a short piece (MD5 fixture-72)", `/x/${keys[0]}`],
      ["a slashed key around a one-letter piece (MD5 fixture-235)", `/x/${keys[1]}`],
      ["a slashed key whose tail reads as camel case (MD5 fixture-325)", `/x/${keys[2]}`],
      ["a 16-character slashed key (SHA-256 fixture-2, 12 bytes)", `/x/${keys[3]}`],
      ["a key with an empty segment (//)", "/x/MFk7wb//tPYBodjxmfmNkA"],
      ["a Metabase public question", `/public/question/${uuid}`],
      ["a Metabase public card", `/public/card/${uuid}`],
      ["a Retool embedded public app", `/embedded/public/${uuid}`],
      ["a public dashboard behind an empty segment", `/public//dashboard/${uuid}`],
      ["a public dashboard in a hash route under /public/", `/public/#/dashboard/${uuid}`],
    ] as const) {
      it(`drops ${label}`, () => {
        expect(keys.every((k) => k.includes("/"))).toBe(true);
        expect(resumableUrl(base + path, (t) => t)).toBeUndefined();
      });
    }

    it("keeps short readable paths, multi-segment records and camel-case segments", () => {
      for (const path of ["/a/b/c", "/en-us/products/shoes", "/orders/12345/items/678", "/repos/acme/widgets/commit/abc123def", "/users/jdoe42/myAccount/settings", "/files/a1b2c3/d4e5f6/doc", `/public/records/${uuid}`, "/public/images/logo.png", "/share/photos/summer"]) {
        expect(resumableUrl(base + path, (t) => t), path).toBe(base + path);
      }
    });

    for (const [label, path, needle] of [
      ["a slashed unpadded Base64 key", `/x/${keys[0]}`, keys[0]?.slice(-12) ?? ""],
      ["a Metabase public question", `/public/question/${uuid}`, uuid],
    ] as const) {
      it(`does not save, reopen or log ${label}`, async () => {
        const url = base + path;
        const { factory, launches } = recordingFactory(() => (launches.length === 0 ? url : "about:blank"));
        const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
        const a = await h.run();
        const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
        expect(runtime).not.toContain(needle);
        expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
        const b = await h.run({ resumeFrom: a.id });
        expect(b.status).toBe("succeeded");
        expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
        for (const id of [a.id, b.id]) expect(readFileSync(join(h.home, "tasks", id, "events.jsonl"), "utf8")).not.toContain(needle);
      });
    }
  }

  it("does not save, reopen or log a share link whose fragment is a padded Base64 key", async () => {
    const key = createHash("sha256").update("test").digest("base64");
    const share = `https://shop.example.test/share#${key}`;
    const { factory, launches } = recordingFactory(() => (launches.length === 0 ? share : "about:blank"));
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    const runtime = readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8");
    expect(runtime).not.toContain(key);
    expect(runtime).not.toContain(key.slice(0, 20));
    expect(JSON.parse(runtime)).not.toHaveProperty("lastUrl");
    const b = await h.run({ resumeFrom: a.id });
    expect(b.status).toBe("succeeded");
    expect(launches[1]?.driver.calls.some((c) => c.method === "open")).toBe(false);
    for (const id of [a.id, b.id]) expect(readFileSync(join(h.home, "tasks", id, "events.jsonl"), "utf8")).not.toContain(key.slice(0, 20));
  });

  it("is not saved when it contains a vault value", async () => {
    const { factory } = recordingFactory(() => "https://shop.example.test/p?x=s3cr3t-pass-123");
    const h = harness({ config: { browser: { parkSec: 0 } }, script: { turns: [[finish("done")]] }, deps: { browserFactory: factory } });
    const a = await h.run();
    expect(readFileSync(join(h.home, "tasks", a.id, "session.json"), "utf8")).not.toContain("s3cr3t-pass-123");
  });
});
