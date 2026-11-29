import type { CaptchaKind } from "./types.js";

/**
 * Page script that hands a solved token to the page: fills the hidden response fields and calls the
 * widget's callback (data-callback attribute, or the callback registered with grecaptcha). Works when
 * the site reads the response field on submit or uses a callback; sites that verify through widget
 * instance state or bind v3 tokens to another action/IP can still reject it.
 */
export function buildInjectionScript(kind: Exclude<CaptchaKind, "image">, token: string): string {
  const selectors: Record<typeof kind, string[]> = {
    recaptcha_v2: ["textarea[name='g-recaptcha-response']", "#g-recaptcha-response"],
    recaptcha_v3: ["textarea[name='g-recaptcha-response']", "#g-recaptcha-response", "input[name='g-recaptcha-response']"],
    hcaptcha: ["textarea[name='h-captcha-response']", "textarea[name='g-recaptcha-response']", "input[name='h-captcha-response']"],
    turnstile: ["input[name='cf-turnstile-response']", "textarea[name='cf-turnstile-response']"],
    funcaptcha: ["input[name='fc-token']", "#FunCaptcha-Token", "input[name='verification-token']"],
  };
  const callbackHosts: Record<typeof kind, string> = {
    recaptcha_v2: ".g-recaptcha[data-callback]",
    recaptcha_v3: ".g-recaptcha[data-callback]",
    hcaptcha: ".h-captcha[data-callback]",
    turnstile: ".cf-turnstile[data-callback]",
    funcaptcha: "[data-callback]",
  };
  return `(() => {
  const token = ${JSON.stringify(token)};
  let fields = 0;
  let callbacks = 0;
  for (const sel of ${JSON.stringify(selectors[kind])}) {
    document.querySelectorAll(sel).forEach((el) => {
      el.value = token;
      if (el.tagName === "TEXTAREA") el.textContent = token;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      fields += 1;
    });
  }
  const call = (fn) => { try { fn(token); callbacks += 1; } catch (e) {} };
  document.querySelectorAll(${JSON.stringify(callbackHosts[kind])}).forEach((el) => {
    const name = el.getAttribute("data-callback");
    if (name && typeof window[name] === "function") call(window[name]);
  });
  const cfg = window.___grecaptcha_cfg;
  if (${JSON.stringify(kind === "recaptcha_v2" || kind === "recaptcha_v3")} && cfg && cfg.clients) {
    const seen = new Set();
    const walk = (o, depth) => {
      if (!o || typeof o !== "object" || depth > 6 || seen.has(o)) return;
      seen.add(o);
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (k === "callback" && typeof v === "function") call(v);
        else if (v && typeof v === "object") walk(v, depth + 1);
      }
    };
    walk(cfg.clients, 0);
  }
  return { fields, callbacks };
})()`;
}
