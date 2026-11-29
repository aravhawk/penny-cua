import type { JsonProviderOptions } from "./capsolver.js";
import { createJsonTaskProvider } from "./json-task.js";
import type { CaptchaKind, CaptchaProvider } from "./types.js";

const TWOCAPTCHA_TASK_TYPES: Partial<Record<CaptchaKind, string>> = {
  recaptcha_v2: "RecaptchaV2TaskProxyless",
  recaptcha_v3: "RecaptchaV3TaskProxyless",
  hcaptcha: "HCaptchaTaskProxyless",
  turnstile: "TurnstileTaskProxyless",
  funcaptcha: "FunCaptchaTaskProxyless",
  image: "ImageToTextTask",
};

/** 2Captcha JSON API v2 (https://2captcha.com/api-docs). Written from the public docs; not run against the live service in CI. */
export function createTwoCaptchaProvider(opts: JsonProviderOptions): CaptchaProvider {
  return createJsonTaskProvider({
    name: "2captcha",
    baseUrl: "https://api.2captcha.com",
    apiKey: opts.apiKey,
    fetch: opts.fetch ?? fetch,
    taskTypes: TWOCAPTCHA_TASK_TYPES,
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
}
