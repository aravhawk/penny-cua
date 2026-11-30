import { rmSync } from "node:fs";
import type { Command } from "commander";
import type { LoadedConfig } from "../../config/load.js";
import { createLinkCli } from "../../payments/factory.js";
import { setupPayments, describeLimits, type PaymentsSetupDeps } from "../../payments/setup.js";
import type { LinkCli } from "../../payments/link-cli.js";
import { PennyError, errorMessage } from "../../util/errors.js";

export interface PaymentsCommandDeps {
  link?: LinkCli;
  install?: PaymentsSetupDeps["install"];
}

/** Register `penny-cua payments setup|status|logout`. Payments go through Stripe Link; penny-cua never stores a card. */
export function register(program: Command, load: () => LoadedConfig, out: (line: string) => void = console.log, deps: PaymentsCommandDeps = {}): void {
  const payments = program.command("payments").description("Pay at checkouts with one-time cards from Stripe Link (penny-cua never stores a card)");

  payments
    .command("setup")
    .description("Install link-cli if needed and sign in to Link (payment access only)")
    .action(async () => {
      const { config } = load();
      out("Payments with Stripe Link");
      const res = await setupPayments({ config, say: out, ...(deps.link ? { link: deps.link } : {}), ...(deps.install ? { install: deps.install } : {}) });
      if (res.status === "connected") return out("Done. Tasks can now call request_payment; every payment still needs your approval in the Link app.");
      throw new PennyError(res.detail ?? "payments setup did not finish", "payments_setup");
    });

  payments
    .command("status")
    .description("Show whether Link is signed in and the spend limits left")
    .action(async () => {
      const { config } = load();
      const link = deps.link ?? createLinkCli(config);
      const version = await link.version();
      if (version === undefined) return out("link-cli: not installed. Run: penny-cua payments setup");
      out(`link-cli: ${version}${config.payments.test ? " (test mode: nothing is charged)" : ""}`);
      const auth = await link.authStatus().catch((err: unknown) => {
        out(`Link: could not check the login: ${errorMessage(err)}`);
        return undefined;
      });
      if (!auth) return;
      if (!auth.authenticated) return out("Link: not signed in. Run: penny-cua payments setup");
      out("Link: signed in");
      const info = await link.userInfo().catch(() => undefined);
      const limits = info ? describeLimits(info) : undefined;
      if (info?.country) out(`Account country: ${info.country}`);
      out(limits ? `Limits: ${limits}` : "Limits: not reported");
    });

  payments
    .command("logout")
    .description("Sign out of Link and forget penny-cua's login")
    .action(async () => {
      const { config, paths } = load();
      const link = deps.link ?? createLinkCli(config);
      await link.logout().catch((err: unknown) => out(`Link: ${errorMessage(err)}`));
      rmSync(paths.linkAuthFile, { force: true });
      out("Signed out of Link. Tasks no longer offer payments. Revoke the connection in the Link app to remove it there too.");
    });
}
