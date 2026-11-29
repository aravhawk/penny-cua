import type { RunnerContext, ToolDefinition } from "../types.js";
import { createCaptchaTools } from "./captcha-tools.js";
import type { IdentityDeps } from "./deps.js";
import { createEmailTools } from "./email-tools.js";
import { createPaymentTools } from "./payments.js";
import { createSecretTools } from "./secret-tools.js";

/**
 * Identity tools for one task: vault_search, fill_secret, fill_totp, generate_secret, save_login,
 * sign_in, get_email_code, get_email_link, solve_captcha, request_payment, fill_card.
 * Every vault value is registered with ctx.redactor and no tool ever returns one.
 * The engine passes this as its `identityToolsFactory`. `offer` leaves out the vault tools (and so
 * payments) when no vault exists and the email tools when no mailbox is configured, because every
 * offered tool schema is paid for on each model call.
 */
export function createIdentityTools(ctx: RunnerContext, deps?: IdentityDeps, offer: { vault?: boolean; email?: boolean } = {}): ToolDefinition[] {
  return [
    ...(offer.vault === false ? [] : createSecretTools(ctx, deps)),
    ...(offer.email === false ? [] : createEmailTools(ctx, deps)),
    ...createCaptchaTools(ctx, deps),
    ...(offer.vault === false ? [] : createPaymentTools(ctx, deps)),
  ];
}
