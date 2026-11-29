import { z } from "zod";
import type { RunnerContext, ToolDefinition } from "../types.js";
import { newId } from "../util/ids.js";
import { hostCovers, normalizeSite } from "../vault/site.js";
import { resolveDeps, type IdentityDeps } from "./deps.js";
import { extractAmounts, parseMoney, tolerance } from "./money.js";
import { currentHost, requireFillable, requireSiteMatch } from "./page.js";
import { ToolFailure, defineTool, textResult } from "./tool.js";

export const APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_REFUSALS = 5;

const CARD_FIELDS = ["number", "exp", "exp_month", "exp_year", "cvc", "name", "zip", "billing_address"] as const;

interface Approval {
  id: string;
  amount: number;
  currency: string;
  host: string;
  allowSubmit: boolean;
  expiresAt: number;
  refusals: number;
}

const TOTAL_SCRIPT = String.raw`(() => {
  const label = /(grand\s+total|order\s+total|total\s+due|amount\s+due|to\s+pay|pay\s+now|^total\b)/i;
  const not = /sub\s*total|total\s+savings|you\s+save/i;
  const found = [];
  document.querySelectorAll("tr, li, div, span, p, dd, dt, td, th, strong, b").forEach((el) => {
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ").trim();
    const t = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (t.length > 0 && t.length < 120 && (label.test(own) || (el.children.length === 0 && label.test(t))) && !not.test(t) && /\d/.test(t)) found.push(t);
  });
  return found.slice(-6);
})()`;

/**
 * Payment flow: request_payment gets a person to approve one exact charge; fill_card then types the
 * card only into the approved merchant's page after re-reading the page total. Approvals are single
 * use, expire after 10 minutes, and are kept in memory per task. Submitting the order is a separate
 * explicit grant. The page-total check is a heuristic: pass total_selector for a reliable read.
 */
export function createPaymentTools(ctx: RunnerContext, rawDeps?: IdentityDeps): ToolDefinition[] {
  const deps = resolveDeps(rawDeps);
  const approvals = new Map<string, Approval>();
  const { browser, vault, redactor } = ctx;

  const requestPayment = defineTool(ctx, {
    name: "request_payment",
    description:
      "Ask a person to approve ONE payment (exact amount, currency and merchant). Required before fill_card. Returns an approval_id valid for 10 minutes and one use. Call it from the checkout page.",
    input: {
      amount: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, "use a plain decimal like 49.99"),
      currency: z.string().regex(/^[A-Za-z]{3}$/, "3-letter code like USD"),
      merchant: z.string().min(1).describe("Merchant name as shown on the checkout."),
      url: z.string().optional().describe("Checkout URL if different from the current page."),
      allow_submit: z.boolean().optional().describe("Also ask permission to click the final purchase button."),
    },
    async run({ amount, currency, merchant, url, allow_submit }) {
      const host = url ? normalizeSite(url) : await currentHost(browser);
      if (!host) throw new ToolFailure("Cannot tell which site this payment is for. Open the checkout page or pass url.");
      const code = currency.toUpperCase();
      const answer = await ctx.ask({
        kind: "payment",
        prompt: `Approve paying ${amount} ${code} to ${merchant} (${host})? ${allow_submit ? "Approving also lets the agent click the final purchase button. " : "The agent will fill the card but not place the order. "}Reply approved or denied.`,
        payment: { amount, currency: code, merchant, url: url ?? `https://${host}` },
        includeScreenshot: true,
      });
      if (answer.value.trim().toLowerCase() !== "approved") {
        ctx.log("info", `payment of ${amount} ${code} at ${host} was not approved`);
        throw new ToolFailure("The payment was denied. Do not retry or look for another way to pay; report that the person declined.");
      }
      const approval: Approval = { id: newId("pay"), amount: Number(amount), currency: code, host, allowSubmit: Boolean(allow_submit), expiresAt: deps.now() + APPROVAL_TTL_MS, refusals: 0 };
      approvals.set(approval.id, approval);
      ctx.log("info", `payment approved: ${amount} ${code} at ${host} (${approval.id})`);
      return textResult(
        `approved. approval_id=${approval.id} for ${amount} ${code} at ${host}, valid 10 minutes, one use. Next: fill_card.${allow_submit ? " You may pass submit_selector." : ""}`,
        { approval_id: approval.id },
      );
    },
  });

  async function pageTotal(totalSelector: string | undefined): Promise<string[]> {
    if (totalSelector) return [await browser.getText(totalSelector)];
    const raw = await browser.evalJs(TOTAL_SCRIPT);
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  }

  const fillCard = defineTool(ctx, {
    name: "fill_card",
    description:
      "Type a saved card into the checkout fields after request_payment was approved. Refuses if the approval is missing, expired, used, for another site, or the page total differs from the approved amount. Does not place the order unless the approval allowed it.",
    input: {
      secret_id: z.string().describe("A card secret from vault_search kind=card."),
      approval_id: z.string(),
      field_selectors: z
        .record(z.string(), z.string())
        .describe(`Map of card field to input selector. Fields: ${CARD_FIELDS.join(", ")}. exp fills MM/YY.`),
      total_selector: z.string().optional().describe("Selector of the order total on the page (recommended)."),
      submit_selector: z.string().optional().describe("Purchase button. Only works if the approval allowed submitting."),
    },
    async run({ secret_id, approval_id, field_selectors, total_selector, submit_selector }) {
      const approval = approvals.get(approval_id);
      if (!approval || approval.expiresAt <= deps.now()) {
        approvals.delete(approval_id);
        throw new ToolFailure("No valid payment approval (unknown, expired or already used). Call request_payment again.");
      }
      const refuse = (reason: string): never => {
        approval.refusals += 1;
        if (approval.refusals >= MAX_REFUSALS) approvals.delete(approval.id);
        throw new ToolFailure(reason);
      };
      const preview = await vault.preview(secret_id);
      if (!preview || preview.kind !== "card") throw new ToolFailure("secret_id must be a saved card (vault_search kind=card).");
      const unknown = Object.keys(field_selectors).filter((f) => !(CARD_FIELDS as readonly string[]).includes(f));
      if (unknown.length > 0) throw new ToolFailure(`Unknown card field(s): ${unknown.join(", ")}. Allowed: ${CARD_FIELDS.join(", ")}.`);
      if (Object.keys(field_selectors).length === 0) throw new ToolFailure("field_selectors is empty.");
      if (submit_selector && !approval.allowSubmit) {
        throw new ToolFailure("This approval does not cover placing the order. Fill the card, then ask via request_payment with allow_submit=true or let the person finish.");
      }

      const host = await currentHost(browser);
      if (!host || !hostCovers(approval.host, host)) refuse(`The page is ${host ?? "unknown"}, but the payment was approved for ${approval.host}. Not filled.`);
      await requireSiteMatch(browser, preview.site);

      const snippets = await pageTotal(total_selector);
      const last = snippets[snippets.length - 1];
      const amounts = last ? extractAmounts(last) : [];
      const bare = last === undefined ? undefined : parseMoney(last);
      const shown = amounts[amounts.length - 1] ?? (bare === undefined ? undefined : { value: bare, codes: [] });
      if (!shown) {
        refuse("Could not read the order total on the page. Pass total_selector pointing at the total amount, then call fill_card again.");
      } else {
        if (Math.abs(shown.value - approval.amount) > tolerance(approval.amount)) {
          refuse(`The page total is ${shown.value} but the approved amount is ${approval.amount} ${approval.currency}. Not filled. Re-check the cart, then call request_payment for the real total.`);
        }
        if (shown.codes.length > 0 && !shown.codes.includes(approval.currency)) {
          refuse(`The page shows a different currency (${shown.codes.join("/")}) than approved (${approval.currency}). Not filled.`);
        }
      }

      for (const selector of Object.values(field_selectors)) await requireFillable(browser, selector);

      approvals.delete(approval.id);
      const values: Record<string, string> = {};
      for (const field of Object.keys(field_selectors)) {
        if (field === "exp") {
          const month = (await vault.getField(secret_id, "exp_month")).padStart(2, "0");
          values[field] = `${month}/${(await vault.getField(secret_id, "exp_year")).slice(-2)}`;
        } else {
          values[field] = await vault.getField(secret_id, field);
        }
        redactor.add(values[field] as string);
      }
      for (const [field, selector] of Object.entries(field_selectors)) await browser.fill(selector, values[field] as string);
      if (submit_selector) await browser.click(submit_selector);
      ctx.log("info", `card ${preview.label} filled for approval ${approval.id}${submit_selector ? " and order submitted" : ""}`);
      return textResult(`filled card "${preview.label}" fields: ${Object.keys(field_selectors).join(", ")}. ${submit_selector ? "Order submitted." : "Order NOT submitted; the approval is used up."}`);
    },
  });

  return [requestPayment, fillCard];
}
