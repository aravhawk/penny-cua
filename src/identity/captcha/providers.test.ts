import { describe, expect, it } from "vitest";
import { configSchema } from "../../config/schema.js";
import { createCaptchaProvider } from "./index.js";
import { createAntiCaptchaProvider } from "./anticaptcha.js";
import { createCapsolverProvider } from "./capsolver.js";
import { createCustomProvider } from "./custom.js";
import { CaptchaProviderError, buildTaskBody } from "./json-task.js";
import { createTwoCaptchaProvider } from "./twocaptcha.js";

interface Req {
  url: string;
  body: Record<string, unknown>;
}

function fakeApi(replies: unknown[], status = 200) {
  const requests: Req[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const reply = replies.shift();
    return new Response(JSON.stringify(reply), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, requests };
}

const noWait = async () => {};
const KEY = "api-key-ABC123";

describe("JSON task providers", () => {
  it("capsolver: creates a task, polls until ready and returns the token", async () => {
    const api = fakeApi([{ errorId: 0, taskId: "t1", status: "idle" }, { errorId: 0, status: "processing" }, { errorId: 0, status: "ready", solution: { gRecaptchaResponse: "TOKEN-1" } }]);
    const p = createCapsolverProvider({ apiKey: KEY, fetch: api.fetch, sleep: noWait });
    const solution = await p.solve({ kind: "recaptcha_v2", websiteUrl: "https://shop.test/login", websiteKey: "SITEKEY" });
    expect(solution.token).toBe("TOKEN-1");
    expect(api.requests.map((r) => r.url)).toEqual(["https://api.capsolver.com/createTask", "https://api.capsolver.com/getTaskResult", "https://api.capsolver.com/getTaskResult"]);
    expect(api.requests[0]?.body).toEqual({ clientKey: KEY, task: { type: "ReCaptchaV2TaskProxyLess", websiteURL: "https://shop.test/login", websiteKey: "SITEKEY" } });
    expect(api.requests[1]?.body).toEqual({ clientKey: KEY, taskId: "t1" });
  });

  it("2captcha and anticaptcha use their own endpoints and task names, and report cost", async () => {
    const two = fakeApi([{ errorId: 0, taskId: 7 }, { errorId: 0, status: "ready", cost: "0.00299", solution: { token: "TS-TOKEN" } }]);
    const solved = await createTwoCaptchaProvider({ apiKey: KEY, fetch: two.fetch, sleep: noWait }).solve({ kind: "turnstile", websiteUrl: "https://a.test", websiteKey: "0x4AAA" });
    expect(solved).toEqual({ token: "TS-TOKEN", costUsd: 0.00299 });
    expect(two.requests[0]?.url).toBe("https://api.2captcha.com/createTask");
    expect((two.requests[0]?.body["task"] as { type: string }).type).toBe("TurnstileTaskProxyless");

    const anti = fakeApi([{ errorId: 0, taskId: 9 }, { errorId: 0, status: "ready", solution: { text: "x7Kp" } }]);
    const text = await createAntiCaptchaProvider({ apiKey: KEY, fetch: anti.fetch, sleep: noWait }).solve({ kind: "image", websiteUrl: "https://a.test", imageBase64: "AAAA" });
    expect(text.text).toBe("x7Kp");
    expect(anti.requests[0]?.url).toBe("https://api.anti-captcha.com/createTask");
    expect(anti.requests[0]?.body["task"]).toEqual({ type: "ImageToTextTask", body: "AAAA" });
  });

  it("custom provider talks to the configured base URL", async () => {
    const api = fakeApi([{ errorId: 0, taskId: "z", status: "ready", solution: { token: "C" } }]);
    const p = createCustomProvider({ apiKey: KEY, baseUrl: "https://solver.internal/v1/", fetch: api.fetch, sleep: noWait });
    expect(p.name).toBe("custom");
    expect((await p.solve({ kind: "hcaptcha", websiteUrl: "https://a.test", websiteKey: "k" })).token).toBe("C");
    expect(api.requests[0]?.url).toBe("https://solver.internal/v1/createTask");
  });

  it("builds kind-specific task bodies", () => {
    expect(buildTaskBody("V3", { kind: "recaptcha_v3", websiteUrl: "u", websiteKey: "k", action: "login", enterprise: true })).toEqual({
      type: "V3",
      websiteURL: "u",
      websiteKey: "k",
      pageAction: "login",
      minScore: 0.7,
      isEnterprise: true,
    });
    expect(buildTaskBody("F", { kind: "funcaptcha", websiteUrl: "u", websiteKey: "pk" })).toEqual({ type: "F", websiteURL: "u", websitePublicKey: "pk" });
  });

  it("surfaces provider errors without echoing the API key", async () => {
    const api = fakeApi([{ errorId: 1, errorCode: "ERROR_ZERO_BALANCE", errorDescription: "Account balance is zero" }]);
    const err = await createCapsolverProvider({ apiKey: KEY, fetch: api.fetch, sleep: noWait }).solve({ kind: "hcaptcha", websiteUrl: "u", websiteKey: "k" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CaptchaProviderError);
    expect((err as Error).message).toBe("capsolver: ERROR_ZERO_BALANCE: Account balance is zero");
    expect((err as Error).message).not.toContain(KEY);
  });

  it("fails on HTTP errors, malformed bodies, timeouts and missing inputs", async () => {
    const http = fakeApi([{}], 503);
    await expect(createCapsolverProvider({ apiKey: KEY, fetch: http.fetch }).solve({ kind: "hcaptcha", websiteUrl: "u", websiteKey: "k" })).rejects.toThrow(/HTTP 503/);

    let t = 0;
    const slow = fakeApi([{ errorId: 0, taskId: 1 }, ...Array.from({ length: 50 }, () => ({ errorId: 0, status: "processing" }))]);
    await expect(
      createCapsolverProvider({ apiKey: KEY, fetch: slow.fetch, sleep: async () => void (t += 5000), now: () => t }).solve({ kind: "hcaptcha", websiteUrl: "u", websiteKey: "k" }, { timeoutMs: 20_000 }),
    ).rejects.toThrow(/timed out/);

    const p = createCapsolverProvider({ apiKey: KEY, fetch: fakeApi([]).fetch });
    await expect(p.solve({ kind: "hcaptcha", websiteUrl: "u" })).rejects.toThrow(/site key/);
    await expect(p.solve({ kind: "image", websiteUrl: "u" })).rejects.toThrow(/image data/);

    const empty = fakeApi([{ errorId: 0, taskId: 1 }, { errorId: 0, status: "ready", solution: {} }]);
    await expect(createCapsolverProvider({ apiKey: KEY, fetch: empty.fetch, sleep: noWait }).solve({ kind: "hcaptcha", websiteUrl: "u", websiteKey: "k" })).rejects.toThrow(/no token/);
  });

  it("supports every kind and estimates a price", () => {
    const p = createTwoCaptchaProvider({ apiKey: KEY, fetch: fakeApi([]).fetch });
    for (const kind of ["recaptcha_v2", "recaptcha_v3", "hcaptcha", "turnstile", "funcaptcha", "image"] as const) {
      expect(p.supports(kind)).toBe(true);
      expect(p.estimateCostUsd(kind)).toBeGreaterThan(0);
    }
  });
});

describe("createCaptchaProvider", () => {
  const providers = configSchema.parse({
    captcha: { providers: [{ kind: "capsolver", apiKey: { env: "TEST_CAPTCHA_KEY" } }, { kind: "custom", apiKey: "k", baseUrl: "https://s.test" }, { kind: "custom", apiKey: "k" }] },
  }).captcha.providers;

  it("resolves env keys lazily and maps kinds", async () => {
    process.env["TEST_CAPTCHA_KEY"] = "from-env";
    const api = fakeApi([{ errorId: 0, taskId: 1, status: "ready", solution: { token: "T" } }]);
    const p = await createCaptchaProvider(providers[0]!, { fetch: api.fetch });
    await p.solve({ kind: "hcaptcha", websiteUrl: "u", websiteKey: "k" });
    expect(api.requests[0]?.body["clientKey"]).toBe("from-env");
    delete process.env["TEST_CAPTCHA_KEY"];
    await expect(createCaptchaProvider(providers[0]!)).rejects.toThrow(/API key is not set/);
    expect((await createCaptchaProvider(providers[1]!)).name).toBe("custom");
    await expect(createCaptchaProvider(providers[2]!)).rejects.toThrow(/baseUrl/);
  });
});
