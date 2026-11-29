import { createCapsolverProvider, type JsonProviderOptions } from "./capsolver.js";
import type { CaptchaProvider } from "./types.js";

/** Any service that speaks the CapSolver-compatible createTask/getTaskResult API at `baseUrl`. */
export function createCustomProvider(opts: JsonProviderOptions & { baseUrl: string }): CaptchaProvider {
  return createCapsolverProvider({ ...opts, name: "custom" });
}
