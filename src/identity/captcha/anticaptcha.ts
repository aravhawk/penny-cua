import type { JsonProviderOptions } from "./capsolver.js";
import { createJsonTaskProvider } from "./json-task.js";
import type { CaptchaKind, CaptchaProvider } from "./types.js";

const ANTICAPTCHA_TASK_TYPES: Partial<Record<CaptchaKind, string>> = {
  recaptcha_v2: "RecaptchaV2TaskProxyless",
  recaptcha_v3: "RecaptchaV3TaskProxyless",
  hcaptcha: "HCaptchaTaskProxyless",
  turnstile: "TurnstileTaskProxyless",
  funcaptcha: "FunCaptchaTaskProxyless",
  image: "ImageToTextTask",
};

/** Anti-Captcha (https://anti-captcha.com/apidoc). Written from the public docs; not run against the live service in CI. */
export function createAntiCaptchaProvider(opts: JsonProviderOptions): CaptchaProvider {
  return createJsonTaskProvider({
    name: "anticaptcha",
    baseUrl: "https://api.anti-captcha.com",
    apiKey: opts.apiKey,
    fetch: opts.fetch ?? fetch,
    taskTypes: ANTICAPTCHA_TASK_TYPES,
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
}
