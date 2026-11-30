import { existsSync } from "node:fs";
import type { Config } from "../config/schema.js";
import { paths, pennyHome } from "../config/paths.js";
import { errorMessage } from "../util/errors.js";
import { createLinkCli } from "./factory.js";
import { installLinkCli } from "./install.js";
import { LinkError, type LinkCli, type UserInfo } from "./link-cli.js";

export interface PaymentsSetupDeps {
  config: Config;
  say(text: string): void;
  /** Replaces the link-cli wrapper built from config. */
  link?: LinkCli;
  /** Replaces the npm install. */
  install?: () => Promise<void>;
}

export interface PaymentsSetupResult {
  status: "connected" | "pending" | "failed";
  /** Why it did not finish, or what to do next. */
  detail?: string;
}

const CLIENT_NAME = "penny-cua";
const LOGIN_WAIT = { intervalSec: 5, maxAttempts: 60, timeoutSec: 300 };

/** "$500.00" style text for a limit in minor units; undefined when Link reported none. */
export function describeLimits(info: UserInfo): string | undefined {
  const money = (minor: number): string => `${(minor / 100).toFixed(2)}`;
  const parts: string[] = [];
  if (typeof info.limits?.perTransaction === "number") parts.push(`${money(info.limits.perTransaction)} per payment`);
  if (typeof info.limits?.dailyRemaining === "number") parts.push(`${money(info.limits.dailyRemaining)} left today`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/**
 * Makes sure link-cli is installed and signed in with payment scope only (no financial insights).
 * Safe to run again: an existing login is kept.
 */
export async function setupPayments(deps: PaymentsSetupDeps): Promise<PaymentsSetupResult> {
  const { say } = deps;
  const p = paths(pennyHome(deps.config.home));
  const resolve = (): LinkCli => deps.link ?? createLinkCli(deps.config);
  try {
    let link = resolve();
    if ((await link.version()) === undefined) {
      say("  Installing @stripe/link-cli (MIT, from npm) into penny-cua's own folder…");
      await (deps.install ?? (() => installLinkCli(p.linkInstallDir)))();
      link = resolve();
      const version = await link.version();
      if (version === undefined) return { status: "failed", detail: "link-cli was installed but does not run. Install it yourself with: npm install -g @stripe/link-cli" };
      say(`  ✔ link-cli ${version}`);
    }

    let auth = await link.authStatus();
    if (auth.authenticated) say("  ✔ Already signed in to Link");
    else {
      const login = await link.login(CLIENT_NAME);
      say(`  Open this link on any device and approve "penny-cua" in the Link app:\n    ${login.verificationUrl}\n  The page shows this phrase; make sure it matches: ${login.phrase}\n  Waiting up to 5 minutes…`);
      try {
        auth = await link.authStatus(LOGIN_WAIT);
      } catch (err) {
        if (!(err instanceof LinkError && err.retryable)) throw err;
      }
      if (!auth.authenticated) return { status: "pending", detail: "Not confirmed yet. Run penny-cua payments setup again once you have approved it." };
      say("  ✔ Signed in to Link (payment access only; no financial insights)");
    }

    const info = await link.userInfo().catch((err: unknown) => {
      say(`  ! Could not read your Link limits: ${errorMessage(err)}`);
      return undefined;
    });
    if (info?.country && !["US", "CA"].includes(info.country)) say(`  ! Link agent payments work for US and Canadian accounts only; this account is in ${info.country}.`);
    const limits = info ? describeLimits(info) : undefined;
    if (limits) say(`  Limits: ${limits}`);
    if (!existsSync(p.linkAuthFile)) say("  ! link-cli did not write its login file where penny-cua looks; tasks will not offer payments until it does.");
    return { status: "connected" };
  } catch (err) {
    return { status: "failed", detail: errorMessage(err) };
  }
}
