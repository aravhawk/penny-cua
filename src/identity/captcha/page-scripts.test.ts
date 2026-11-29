import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { detectScript, parseDetections } from "./detect.js";
import { buildInjectionScript } from "./inject.js";

interface FakeEl {
  attrs?: Record<string, string>;
  className?: string;
  id?: string;
  name?: string;
  value?: string;
  tagName?: string;
  textContent?: string;
  events?: string[];
}

function el(e: FakeEl) {
  return {
    ...e,
    tagName: e.tagName ?? "DIV",
    className: e.className ?? "",
    getAttribute: (n: string) => e.attrs?.[n] ?? null,
    dispatchEvent: (ev: { type: string }) => void e.events?.push(ev.type),
  };
}

function pageContext(map: Record<string, ReturnType<typeof el>[]>, extra: Record<string, unknown> = {}) {
  return {
    document: {
      title: "Sign in",
      querySelectorAll: (sel: string) => map[sel] ?? [],
      querySelector: (sel: string) => map[sel]?.[0] ?? null,
    },
    location: { href: "https://shop.test/login" },
    URL,
    URLSearchParams,
    Event: class {
      constructor(public type: string) {}
    },
    ...extra,
  };
}

describe("detectScript", () => {
  it("finds widgets from containers, iframes and script tags", () => {
    const ctx = pageContext({
      ".g-recaptcha, [data-sitekey], .h-captcha, .cf-turnstile": [
        el({ className: "g-recaptcha", attrs: { "data-sitekey": "RK2", "data-size": "invisible" } }),
        el({ className: "h-captcha", attrs: { "data-sitekey": "HK" } }),
        el({ className: "cf-turnstile", attrs: { "data-sitekey": "0xTS", "data-action": "login" } }),
      ],
      "iframe[src]": [
        el({ attrs: { src: "https://www.google.com/recaptcha/enterprise/anchor?k=ENTKEY&size=normal" } }),
        el({ attrs: { src: "https://client-api.arkoselabs.com/fc/gc/?pk=ARK-PK" } }),
      ],
      "script[src*='recaptcha']": [el({ attrs: { src: "https://www.google.com/recaptcha/api.js?render=V3KEY" } }), el({ attrs: { src: "https://www.google.com/recaptcha/api.js?render=explicit" } })],
    });
    const parsed = parseDetections(runInNewContext(detectScript, ctx));
    expect(parsed.url).toBe("https://shop.test/login");
    expect(parsed.detections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "recaptcha_v2", siteKey: "RK2", invisible: true }),
        expect.objectContaining({ kind: "hcaptcha", siteKey: "HK" }),
        expect.objectContaining({ kind: "turnstile", siteKey: "0xTS", action: "login" }),
        expect.objectContaining({ kind: "recaptcha_v2", siteKey: "ENTKEY", enterprise: true }),
        expect.objectContaining({ kind: "funcaptcha", siteKey: "ARK-PK" }),
        expect.objectContaining({ kind: "recaptcha_v3", siteKey: "V3KEY" }),
      ]),
    );
    expect(parsed.detections).toHaveLength(6);
  });

  it("detects image captchas with their answer input, and finds nothing on a clean page", () => {
    const withImage = pageContext({
      "img[src*='captcha' i], img[id*='captcha' i], img[alt*='captcha' i], img[class*='captcha' i]": [el({ id: "captchaImg", tagName: "IMG" })],
      "input[name*='captcha' i], input[id*='captcha' i]": [el({ id: "captchaInput", tagName: "INPUT" })],
    });
    expect(parseDetections(runInNewContext(detectScript, withImage)).detections).toEqual([{ kind: "image", imageSelector: "#captchaImg", answerSelector: "#captchaInput" }]);
    expect(parseDetections(runInNewContext(detectScript, pageContext({}))).detections).toEqual([]);
  });

  it("flags Cloudflare interstitials", () => {
    const ctx = pageContext({ "#challenge-form, #cf-challenge-running, .cf-browser-verification": [el({})] });
    ctx.document.title = "Just a moment...";
    expect(parseDetections(runInNewContext(detectScript, ctx)).detections).toEqual([{ kind: "turnstile", interstitial: true }]);
  });

  it("treats garbage as nothing detected", () => {
    expect(parseDetections("nope")).toEqual({ url: "", detections: [] });
    expect(parseDetections({ url: "u", detections: [{ kind: "bogus" }] })).toEqual({ url: "", detections: [] });
  });
});

describe("buildInjectionScript", () => {
  it("sets response fields, fires events and calls data-callback and grecaptcha callbacks", () => {
    const events: string[] = [];
    const textarea = el({ tagName: "TEXTAREA", events });
    const widget = el({ attrs: { "data-callback": "onSolved" } });
    const onSolved = vi.fn();
    const clientCallback = vi.fn();
    const ctx = pageContext(
      { "textarea[name='g-recaptcha-response']": [textarea], ".g-recaptcha[data-callback]": [widget] },
      { window: undefined as unknown, ___grecaptcha_cfg: { clients: { 0: { aa: { l: { callback: clientCallback } } } } }, onSolved },
    );
    (ctx as Record<string, unknown>)["window"] = ctx;
    const result = runInNewContext(buildInjectionScript("recaptcha_v2", "TOKEN-\"quoted\""), ctx);
    expect(result).toEqual({ fields: 1, callbacks: 2 });
    expect(textarea.value).toBe('TOKEN-"quoted"');
    expect(events).toEqual(["input", "change"]);
    expect(onSolved).toHaveBeenCalledWith('TOKEN-"quoted"');
    expect(clientCallback).toHaveBeenCalledWith('TOKEN-"quoted"');
  });

  it("targets the right fields per kind", () => {
    const input = el({ tagName: "INPUT" });
    const ctx = pageContext({ "input[name='cf-turnstile-response']": [input] });
    (ctx as Record<string, unknown>)["window"] = ctx;
    expect(runInNewContext(buildInjectionScript("turnstile", "ts"), ctx)).toEqual({ fields: 1, callbacks: 0 });
    expect(input.value).toBe("ts");
    for (const kind of ["recaptcha_v3", "hcaptcha", "funcaptcha"] as const) {
      expect(() => new (Function as unknown as new (s: string) => unknown)(`return ${buildInjectionScript(kind, "t")}`)).not.toThrow();
    }
  });
});
