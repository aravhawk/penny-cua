import { createJsonTaskProvider } from "./json-task.js";
import type { CaptchaProvider, CaptchaKind } from "./types.js";

export interface JsonProviderOptions {
  apiKey: string;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

const CAPSOLVER_TASK_TYPES: Partial<Record<CaptchaKind, string>> = {
  recaptcha_v2: "ReCaptchaV2TaskProxyLess",
  recaptcha_v3: "ReCaptchaV3TaskProxyLess",
  hcaptcha: "HCaptchaTaskProxyLess",
  turnstile: "AntiTurnstileTaskProxyLess",
  funcaptcha: "FunCaptchaTaskProxyLess",
  image: "ImageToTextTask",
};

/** CapSolver (https://docs.capsolver.com). Written from the public API docs; not run against the live service in CI. */
export function createCapsolverProvider(opts: JsonProviderOptions & { baseUrl?: string; name?: string }): CaptchaProvider {
  return createJsonTaskProvider({
    name: opts.name ?? "capsolver",
    baseUrl: opts.baseUrl ?? "https://api.capsolver.com",
    apiKey: opts.apiKey,
    fetch: opts.fetch ?? fetch,
    taskTypes: CAPSOLVER_TASK_TYPES,
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
}
