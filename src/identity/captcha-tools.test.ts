import { afterEach, describe, expect, it } from "vitest";
import { makeTestContext, textOf, type TestContext } from "../../tests/helpers/identity.js";
import type { ConfigInput } from "../config/schema.js";
import type { CaptchaKind, CaptchaProvider, CaptchaTask } from "./captcha/types.js";
import { createIdentityTools } from "./tools.js";

let t: TestContext;
afterEach(() => t?.cleanup());

interface FakeProvider extends CaptchaProvider {
  tasks: CaptchaTask[];
}

function provider(name: string, behaviour: (task: CaptchaTask) => Promise<{ token?: string; text?: string; costUsd?: number }>, cost = 0.003): FakeProvider {
  const tasks: CaptchaTask[] = [];
  return {
    name,
    tasks,
    supports: () => true,
    estimateCostUsd: (_k: CaptchaKind) => cost,
    solve: async (task) => {
      tasks.push(task);
      return behaviour(task);
    },
  };
}

const RECAPTCHA_PAGE = { url: "https://shop.test/login", detections: [{ kind: "recaptcha_v2", siteKey: "SITEKEY123" }] };

async function setup(config: NonNullable<ConfigInput["captcha"]>, providers: CaptchaProvider[] = [], page: unknown = RECAPTCHA_PAGE) {
  t = await makeTestContext({ captcha: config }, (ctx) => createIdentityTools(ctx, { captchaProviders: providers }));
  t.driver.pageUrl = "https://shop.test/login";
  t.driver.onEval = (script) => {
    if (script.includes("detections")) return page;
    if (script.includes("g-recaptcha-response") || script.includes("cf-turnstile-response")) return { fields: 1, callbacks: 1 };
    return undefined;
  };
}

describe("solve_captcha ladder", () => {
  it("first guides the agent through its own attempts, counting them per task", async () => {
    await setup({ builtinAttempts: 2, hitlFallback: false });
    const first = await t.run("solve_captcha", {});
    expect(textOf(first)).toMatch(/recaptcha_v2.*attempt 1 of 2.*I'm not a robot/s);
    expect(first.structured).toMatchObject({ stage: "builtin", attempt: 1 });
    expect(textOf(await t.run("solve_captcha", {}))).toMatch(/attempt 2 of 2/);
    const third = await t.run("solve_captcha", {});
    expect(third.isError).toBe(true);
    expect(textOf(third)).toMatch(/No solver is configured/);
  });

  it("escalate=true skips the agent's own attempts and uses a paid provider, injecting the token", async () => {
    const p = provider("capsolver", async () => ({ token: "SOLVED-TOKEN-XYZ", costUsd: 0.002 }));
    await setup({ builtinAttempts: 3, hitlFallback: false }, [p]);
    const res = await t.run("solve_captcha", { escalate: true });
    expect(textOf(res)).toBe("Captcha solved by capsolver; token injected (1 response field(s), 1 callback(s)). Submit the form now.");
    expect(p.tasks).toEqual([{ kind: "recaptcha_v2", websiteUrl: "https://shop.test/login", websiteKey: "SITEKEY123" }]);
    const injection = t.driver.calls.find((c) => c.method === "evalJs" && String(c.args[0]).includes("(() => {\n  const token"));
    expect(injection).toBeDefined();
    expect(t.observed()).not.toContain("SOLVED-TOKEN-XYZ");
  });

  it("runs providers after builtin attempts are used up (builtinAttempts=0 goes straight to providers)", async () => {
    const p = provider("p", async () => ({ token: "T" }));
    await setup({ builtinAttempts: 0, hitlFallback: false }, [p]);
    expect(textOf(await t.run("solve_captcha", {}))).toMatch(/solved by p/);
  });

  it("falls through failing providers to the next, then reports notes", async () => {
    const bad = provider("bad", async () => Promise.reject(new Error("ERROR_ZERO_BALANCE")));
    const good = provider("good", async () => ({ token: "T" }));
    await setup({ builtinAttempts: 0, hitlFallback: false }, [bad, good]);
    expect(textOf(await t.run("solve_captcha", {}))).toMatch(/solved by good/);

    const only = provider("only", async () => Promise.reject(new Error("timed out")));
    await setup({ builtinAttempts: 0, hitlFallback: false }, [only]);
    const res = await t.run("solve_captcha", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/only: timed out/);
  });

  it("enforces the spend cap across solves", async () => {
    const p = provider("p", async () => ({ token: "T", costUsd: 0.004 }), 0.004);
    await setup({ builtinAttempts: 0, hitlFallback: false, maxSpendUsd: 0.005 }, [p]);
    expect(textOf(await t.run("solve_captcha", {}))).toMatch(/solved by p/);
    const second = await t.run("solve_captcha", {});
    expect(second.isError).toBe(true);
    expect(textOf(second)).toMatch(/spend cap of \$0.005 reached/);
    expect(p.tasks).toHaveLength(1);
  });

  it("asks a human with a screenshot when providers fail or are absent", async () => {
    await setup({ builtinAttempts: 0, hitlFallback: true });
    t.answers.push({ value: "done" });
    const res = await t.run("solve_captcha", {});
    expect(textOf(res)).toBe("A person solved the captcha. Continue the task.");
    expect(t.asks).toHaveLength(1);
    expect(t.asks[0]).toMatchObject({ kind: "approval", includeScreenshot: true });
    expect(t.asks[0]?.prompt).toMatch(/recaptcha_v2 captcha is blocking progress on shop.test/);
  });

  it("does not send a person to the browser window when the browser is headless", async () => {
    await setup({ builtinAttempts: 0, hitlFallback: true });
    t.ctx.headless = true;
    const res = await t.run("solve_captcha", {});
    expect(t.asks).toHaveLength(0);
    expect(textOf(res)).toMatch(/the browser runs headless, so a person cannot solve it by hand.*Report the blocker/s);
    expect(textOf(res)).not.toMatch(/browser window/);
  });

  it("reports when the human cannot solve it or does not answer", async () => {
    await setup({ builtinAttempts: 0, hitlFallback: true });
    t.answers.push({ value: "cannot" });
    expect(textOf(await t.run("solve_captcha", {}))).toMatch(/a person could not solve it.*Report the blocker/s);
    expect(textOf(await t.run("solve_captcha", {}))).toMatch(/no human answer: no answer queued/);
  });

  it("goes to a human for Cloudflare interstitials without paying a provider", async () => {
    const p = provider("p", async () => ({ token: "T" }));
    await setup({ builtinAttempts: 0, hitlFallback: true }, [p], { url: "https://shop.test/", detections: [{ kind: "turnstile", interstitial: true }] });
    t.answers.push({ value: "done" });
    await t.run("solve_captcha", {});
    expect(p.tasks).toEqual([]);
    expect(t.asks).toHaveLength(1);
  });

  it("handles pages with no detected captcha, explicit kinds, and missing site keys", async () => {
    await setup({ builtinAttempts: 0, hitlFallback: false }, [provider("p", async () => ({ token: "T" }))], { url: "u", detections: [] });
    expect(textOf(await t.run("solve_captcha", {}))).toMatch(/No captcha detected.*kind set/);
    const noKey = await t.run("solve_captcha", { kind: "hcaptcha" });
    expect(textOf(noKey)).toMatch(/no site key found; pass site_key/);
    const given = await t.run("solve_captcha", { kind: "hcaptcha", site_key: "HK", action: "x" });
    expect(textOf(given)).toMatch(/solved by p/);
  });

  it("solves image captchas by reading the image and typing the answer", async () => {
    const p = provider("ocr", async () => ({ text: "x7Kp" }));
    await setup({ builtinAttempts: 0, hitlFallback: false }, [p], { url: "https://shop.test/", detections: [{ kind: "image", imageSelector: "#cap", answerSelector: "#answer" }] });
    t.driver.onEval = (script) => {
      if (script.includes("canvas")) return "BASE64PNG";
      if (script.includes("detections")) return { url: "https://shop.test/", detections: [{ kind: "image", imageSelector: "#cap", answerSelector: "#answer" }] };
      return undefined;
    };
    const res = await t.run("solve_captcha", {});
    expect(textOf(res)).toMatch(/Image captcha solved by ocr and typed/);
    expect(p.tasks[0]).toMatchObject({ kind: "image", imageBase64: "BASE64PNG" });
    expect(t.driver.callsTo("fill")).toEqual([["#answer", "x7Kp"]]);
  });
});
