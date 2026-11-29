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
 * The engine passes this as its `identityToolsFactory`.
 */
export function createIdentityTools(ctx: RunnerContext, deps?: IdentityDeps): ToolDefinition[] {
  return [...createSecretTools(ctx, deps), ...createEmailTools(ctx, deps), ...createCaptchaTools(ctx, deps), ...createPaymentTools(ctx, deps)];
}
