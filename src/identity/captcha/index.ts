import { resolveSecretRef } from "../../config/load.js";
import type { Config } from "../../config/schema.js";
import type { Vault } from "../../types.js";
import { createAntiCaptchaProvider } from "./anticaptcha.js";
import { createCapsolverProvider } from "./capsolver.js";
import { createCustomProvider } from "./custom.js";
import { createTwoCaptchaProvider } from "./twocaptcha.js";
import type { CaptchaProvider } from "./types.js";

export type { CaptchaProvider } from "./types.js";

/** Builds a provider from a `config.captcha.providers` entry, resolving the API key (literal, env or vault). */
export async function createCaptchaProvider(
  cfg: Config["captcha"]["providers"][number],
  deps: { vault?: Vault; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<CaptchaProvider> {
  const apiKey = await resolveSecretRef(cfg.apiKey, deps.vault);
  if (!apiKey) throw new Error(`captcha provider ${cfg.kind}: API key is not set`);
  const opts = { apiKey, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.now ? { now: deps.now } : {}) };
  switch (cfg.kind) {
    case "capsolver":
      return createCapsolverProvider(opts);
    case "2captcha":
      return createTwoCaptchaProvider(opts);
    case "anticaptcha":
      return createAntiCaptchaProvider(opts);
    case "custom":
      if (!cfg.baseUrl) throw new Error("captcha provider custom needs baseUrl");
      return createCustomProvider({ ...opts, baseUrl: cfg.baseUrl });
  }
}
