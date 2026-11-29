import { z } from "zod";
import { CAPTCHA_KINDS } from "./types.js";

const detectionSchema = z.object({
  kind: z.enum(CAPTCHA_KINDS as [string, ...string[]]),
  siteKey: z.string().optional(),
  action: z.string().optional(),
  invisible: z.boolean().optional(),
  enterprise: z.boolean().optional(),
  /** Cloudflare full-page challenge: a token cannot be injected, only a human or a stealthier browser passes. */
  interstitial: z.boolean().optional(),
  imageSelector: z.string().optional(),
  answerSelector: z.string().optional(),
});

export type CaptchaDetection = Omit<z.infer<typeof detectionSchema>, "kind"> & { kind: (typeof CAPTCHA_KINDS)[number] };

const resultSchema = z.object({ url: z.string(), detections: z.array(detectionSchema) });

/**
 * Page script that looks for captcha widgets: reCAPTCHA v2/v3 (+ enterprise), hCaptcha, Turnstile,
 * Arkose FunCaptcha, Cloudflare interstitials and plain image captchas. Detection is best effort:
 * widgets rendered inside closed shadow roots or loaded lazily after interaction are missed.
 */
export const detectScript = `(() => {
  const out = [];
  const seen = new Set();
  const add = (d) => { const k = d.kind + ":" + (d.siteKey || d.imageSelector || ""); if (!seen.has(k)) { seen.add(k); out.push(d); } };
  const param = (url, name) => {
    try {
      const u = new URL(url, location.href);
      return u.searchParams.get(name) || new URLSearchParams(u.hash.replace(/^#/, "")).get(name);
    } catch (e) { return null; }
  };
  const all = (sel) => Array.from(document.querySelectorAll(sel));
  all(".g-recaptcha, [data-sitekey], .h-captcha, .cf-turnstile").forEach((el) => {
    const key = el.getAttribute("data-sitekey") || undefined;
    const cls = el.className && el.className.toString ? el.className.toString() : "";
    if (cls.includes("h-captcha")) add({ kind: "hcaptcha", siteKey: key });
    else if (cls.includes("cf-turnstile")) add({ kind: "turnstile", siteKey: key, action: el.getAttribute("data-action") || undefined });
    else if (cls.includes("g-recaptcha")) add({ kind: "recaptcha_v2", siteKey: key, invisible: el.getAttribute("data-size") === "invisible" });
  });
  all("iframe[src]").forEach((f) => {
    const src = f.getAttribute("src") || "";
    if (/recaptcha[/](api2|enterprise)[/](anchor|bframe)/.test(src)) add({ kind: "recaptcha_v2", siteKey: param(src, "k") || undefined, invisible: param(src, "size") === "invisible", enterprise: src.includes("/enterprise/") });
    else if (src.includes("hcaptcha.com")) add({ kind: "hcaptcha", siteKey: param(src, "sitekey") || undefined });
    else if (src.includes("challenges.cloudflare.com")) add({ kind: "turnstile" });
    else if (/arkoselabs|funcaptcha/.test(src)) add({ kind: "funcaptcha", siteKey: param(src, "pk") || undefined });
  });
  all("script[src*='recaptcha']").forEach((s) => {
    const src = s.getAttribute("src") || "";
    const render = param(src, "render");
    if (render && render !== "explicit") add({ kind: "recaptcha_v3", siteKey: render, enterprise: src.includes("enterprise") });
  });
  all("[data-pkey]").forEach((el) => add({ kind: "funcaptcha", siteKey: el.getAttribute("data-pkey") || undefined }));
  if (/just a moment|attention required/i.test(document.title) && (document.querySelector("#challenge-form, #cf-challenge-running, .cf-browser-verification") || document.querySelector("iframe[src*='challenges.cloudflare.com']"))) {
    add({ kind: "turnstile", interstitial: true });
  }
  all("img[src*='captcha' i], img[id*='captcha' i], img[alt*='captcha' i], img[class*='captcha' i]").forEach((img) => {
    const input = document.querySelector("input[name*='captcha' i], input[id*='captcha' i]");
    const answer = input ? (input.id ? "#" + input.id : input.name ? 'input[name="' + input.name + '"]' : undefined) : undefined;
    add({ kind: "image", imageSelector: img.id ? "#" + img.id : "img[src*='captcha' i]", answerSelector: answer });
  });
  return { url: location.href, detections: out };
})()`;

/** Validates what detectScript returned; unknown shapes mean "nothing detected". */
export function parseDetections(raw: unknown): { url: string; detections: CaptchaDetection[] } {
  const parsed = resultSchema.safeParse(raw);
  return parsed.success ? (parsed.data as { url: string; detections: CaptchaDetection[] }) : { url: "", detections: [] };
}
