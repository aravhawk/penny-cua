import { afterEach, describe, expect, it } from "vitest";
import { createHarness, FakeDriver, type Harness } from "../../tests/helpers/engine-harness.js";
import { fakeBrowserMcpSpec } from "../../tests/helpers/fake-browser-mcp.js";
import type { BrowserFactory } from "./deps.js";

/**
 * Daemon-side screenshots (question screenshots, take_screenshot_artifact, escalation and the vision helper) use
 * the browser driver directly, outside the proxy's allowedDomains guard. A page that moved off the list after the
 * agent's last proxied call (a redirect while a question waits) must not be captured, saved or sent to a model.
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
const GLM = "z-ai/glm-5.3-flash";
const ALLOWED = "https://shop.example.test/cart";
const FORBIDDEN = "https://evil.example.invalid/landing";

/** A browser that starts on an allowed page; filling `@redirect` stands in for the page redirecting off the list. */
class RedirectingDriver extends FakeDriver {
  page = ALLOWED;
  shots = 0;
  override async url(): Promise<string> {
    return this.page;
  }
  override async fill(selector: string, text: string): Promise<void> {
    await super.fill(selector, text);
    if (selector === "@redirect") this.page = FORBIDDEN;
  }
  override async screenshot(): Promise<Buffer> {
    this.shots += 1;
    return Buffer.from(`png of ${this.page}`);
  }
}

function factory(): { browserFactory: BrowserFactory; driver: RedirectingDriver } {
  const driver = new RedirectingDriver();
  return { driver, browserFactory: async () => ({ driver, mcpServers: [fakeBrowserMcpSpec()], cleanup: async () => undefined }) };
}

const redirect = { call: "penny.fill_secret", args: { secret_id: "s", selector: "@redirect" } };
const finish = { call: "penny.finish_task", args: { outcome: "success", summary: "done" } };

describe("daemon-side screenshots under allowedDomains", () => {
  it("withholds question and task screenshots of a page that redirected off the list", async () => {
    const { browserFactory, driver } = factory();
    const h = harness({
      script: { turns: [[redirect, { call: "penny.ask_human", args: { kind: "approval", prompt: "Approve the order on your phone", include_screenshot: true } }, { call: "penny.take_screenshot_artifact", args: { name: "proof" } }, finish]] },
      deps: { browserFactory },
    });
    const started = await h.engine.startTask({ prompt: "Check out", allowedDomains: ["shop.example.test"] });
    const waiting = await h.engine.waitTask(started.id, { until: "done_or_question", timeoutMs: 30_000 });
    expect(waiting.status).toBe("waiting_input");
    expect(waiting.pendingQuestion?.screenshotArtifactId).toBeUndefined();
    await h.engine.answerQuestion(started.id, waiting.pendingQuestion?.id ?? "", { value: "done" });
    const done = await h.engine.waitTask(started.id, { timeoutMs: 30_000 });
    expect(done.status).toBe("succeeded");
    const artifacts = await h.engine.listArtifacts(started.id);
    expect(artifacts.filter((a) => a.kind === "screenshot")).toEqual([]);
    const shot = h.mockLog().find((e) => e.type === "toolResult" && e["call"] === "penny.take_screenshot_artifact");
    expect(shot?.["isError"]).toBe(true);
    expect(String(shot?.["text"])).toMatch(/screenshot withheld/);
    expect(String(shot?.["text"])).not.toContain("landing");
    // Nothing of the forbidden page was captured: the address is checked before the screenshot is taken.
    expect(driver.shots).toBe(0);
  });

  it("still takes task screenshots on an allowed page", async () => {
    const { browserFactory, driver } = factory();
    const h = harness({ script: { turns: [[{ call: "penny.take_screenshot_artifact", args: { name: "proof" } }, finish]] }, deps: { browserFactory } });
    const done = await h.run({ allowedDomains: ["shop.example.test"] });
    expect(done.status).toBe("succeeded");
    expect((await h.engine.listArtifacts(done.id)).some((a) => a.kind === "screenshot" && a.name === "proof.png")).toBe(true);
    expect(driver.shots).toBe(1);
  });

  it("sends no escalation screenshot of a page that redirected off the list", async () => {
    const { browserFactory, driver } = factory();
    const stuck = { rpc: { path: "/stuck", body: { reason: "ref_error" } } };
    const h = harness({
      config: { escalation: { agent: "mock", steps: 2 } },
      script: { caps: { models: [DEEPSEEK], efforts: ["high", "low", "max"] }, turns: [[redirect, stuck, { sleep: 20_000 }], [finish]] },
      agentExtra: { model: DEEPSEEK },
      deps: { browserFactory },
    });
    const done = await h.run({ allowedDomains: ["shop.example.test"] });
    expect(done.status).toBe("succeeded");
    const prompts = h.mockLog().filter((e) => e.type === "prompt");
    expect(prompts[1]?.["text"]).toMatch(/stuck \(ref_error\)/);
    expect(prompts.every((p) => p["images"] === 0)).toBe(true);
    expect(driver.shots).toBe(0);
  });

  it("sends the vision helper no screenshot of a page that redirected off the list", async () => {
    const { browserFactory, driver } = factory();
    const look = { rpc: { path: "/look", body: { reason: "empty tree", question: "Which element is the red swatch?" } } };
    const h = harness({
      config: { vision: { agent: "mock", model: GLM } },
      script: { caps: { models: [DEEPSEEK, GLM] }, turns: [[redirect, look, finish]] },
      agentExtra: { model: DEEPSEEK },
      deps: { browserFactory },
    });
    const done = await h.run({ allowedDomains: ["shop.example.test"] });
    expect(done.status).toBe("succeeded");
    expect(h.mockLog().some((e) => e.type === "prompt" && e["images"] === 1)).toBe(false);
    expect(h.mockLog().find((e) => e.type === "rpc" && e["path"] === "/look")?.["body"]).toBe("{}");
    expect(driver.shots).toBe(0);
    const events = [];
    for await (const e of h.engine.events(done.id)) events.push(e);
    expect(events.some((e) => e.type === "log" && /vision helper failed .*screenshot withheld/.test(e.text))).toBe(true);
  });
});
