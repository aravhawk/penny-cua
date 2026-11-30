import type { LinkCli } from "../payments/link-cli.js";
import { sleep } from "../util/time.js";
import type { Mailbox } from "./email/types.js";
import type { CaptchaProvider } from "./captcha/types.js";

/** Test seams. Production callers pass nothing. */
export interface IdentityDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  /** Replaces the mailbox built from config.email. */
  mailbox?: Mailbox | undefined;
  /** Replaces the link-cli wrapper built from config.payments. */
  link?: LinkCli;
  /** Replaces the providers built from config.captcha.providers. */
  captchaProviders?: CaptchaProvider[];
}

export interface ResolvedDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  fetch: typeof fetch;
}

export function resolveDeps(deps: IdentityDeps = {}): ResolvedDeps {
  return {
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms) => sleep(ms)),
    fetch: deps.fetch ?? fetch,
  };
}
