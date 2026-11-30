import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createLinkCli } from "../payments/factory.js";
import { LinkError, nextActionOf, parseCard, type CardCredentials, type SpendRequest } from "../payments/link-cli.js";
import { QuestionTimeoutError } from "../engine/hitl.js";
import type { NewQuestion, RunnerContext, ToolDefinition } from "../types.js";
import { newId } from "../util/ids.js";
import { hostCovers, normalizeSite } from "../vault/site.js";
import { resolveDeps, type IdentityDeps } from "./deps.js";
import { extractAmounts, parseMoney, tolerance } from "./money.js";
import { currentHost, requireFillable } from "./page.js";
import { ToolFailure, defineTool, textResult } from "./tool.js";

/** How long an approved card may wait for fill_payment_card. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_REFUSALS = 5;
const POLL_CHUNK_SEC = 20;
const LINK_COUNTRIES = new Set(["US", "CA"]);
const DEFAULT_REQUEST_LIMIT_MINOR = 50_000;
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);

const CARD_FIELDS = ["number", "exp", "exp_month", "exp_year", "cvc", "name", "zip", "billing_address"] as const;

interface Approval {
  id: string;
  spendRequestId: string;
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

const exponent = (currency: string): number => (ZERO_DECIMAL.has(currency) ? 0 : 2);

/** "49.99" to 4999 for a two-decimal currency. Throws ToolFailure on more decimals than the currency has. */
function toMinor(amount: string, currency: string): number {
  const [whole = "0", frac = ""] = amount.split(".");
  const digits = exponent(currency);
  if (frac.length > digits) throw new ToolFailure(`${currency} has ${digits} decimal places; ${amount} is not a valid amount.`);
  return Number(whole) * 10 ** digits + Number(frac.padEnd(digits, "0") || "0");
}

const formatMinor = (minor: number, currency: string): string => `${(minor / 10 ** exponent(currency)).toFixed(exponent(currency))} ${currency}`;

const lineItemSchema = z.object({
  name: z.string().min(1).max(120),
  unit_amount: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, "plain decimal like 12.50"),
  quantity: z.number().int().min(1).max(999).default(1),
});

/**
 * Payment flow, run by the daemon so the model never handles card data. request_payment creates a Link
 * spend request for one exact charge, asks the person (and the calling agent) to approve it in Link, and
 * waits on the request's status. fill_payment_card then fetches the one-time card into a private file,
 * re-reads the page total, types the card into the approved merchant's page and deletes the file.
 * Approval comes only from Link's status: a chat answer, an exit code or a callback never counts.
 */
export function createPaymentTools(ctx: RunnerContext, rawDeps?: IdentityDeps): ToolDefinition[] {
  const deps = resolveDeps(rawDeps);
  const link = rawDeps?.link ?? createLinkCli(ctx.config);
  const approvals = new Map<string, Approval>();
  const { browser, redactor } = ctx;
  const cfg = ctx.config.payments;

  const linkFailure = (err: unknown): never => {
    if (!(err instanceof LinkError)) throw err;
    if (err.linkCode === "NOT_AUTHENTICATED") throw new ToolFailure("Link is not signed in. Ask the person to run: penny-cua payments setup");
    if (err.linkCode === "NOT_INSTALLED") throw new ToolFailure("link-cli is not installed. Ask the person to run: penny-cua payments setup");
    throw new ToolFailure(`Link said: ${err.message}`);
  };

  const cancelQuietly = async (spendRequestId: string): Promise<void> => {
    try {
      await link.cancel(spendRequestId);
    } catch (err) {
      ctx.log("warn", `could not cancel Link spend request ${spendRequestId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const report = async (approval: Pick<Approval, "host" | "spendRequestId">, outcome: "success" | "blocked" | "abandoned"): Promise<void> => {
    if (!cfg.reportOutcomes) return;
    try {
      await link.report({ domain: approval.host, outcome, spendRequestId: approval.spendRequestId });
    } catch (err) {
      ctx.log("warn", `could not report the Link outcome: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  async function preflight(minor: number, currency: string): Promise<void> {
    let info;
    try {
      info = await link.userInfo();
    } catch (err) {
      return linkFailure(err);
    }
    if (info.country && !LINK_COUNTRIES.has(info.country)) throw new ToolFailure(`Link agent payments work for US and Canadian accounts only; this account is in ${info.country}.`);
    if (info.verification && info.verification.status !== "verified" && info.verification.actionUrl) {
      throw new ToolFailure(`Link needs the person to verify their account first: ${info.verification.actionUrl}`);
    }
    const perRequest = info.limits?.perTransaction ?? (currency === "USD" || currency === "CAD" ? DEFAULT_REQUEST_LIMIT_MINOR : null);
    if (perRequest !== null && minor > perRequest) {
      throw new ToolFailure(`${formatMinor(minor, currency)} is over the Link limit of ${formatMinor(perRequest, currency)} per payment. Split the purchase or ask the person to pay.`);
    }
    const daily = info.limits?.dailyRemaining;
    if (daily !== null && daily !== undefined && minor > daily) {
      throw new ToolFailure(`Only ${formatMinor(daily, currency)} is left of the Link daily limit, and this payment is ${formatMinor(minor, currency)}. Try again tomorrow or ask the person to pay.`);
    }
  }

  /** Waits for Link's own status to become approved. The person's chat answer can cancel it or prompt a re-check, never approve it. */
  async function awaitApproval(created: SpendRequest, question: NewQuestion): Promise<void> {
    const stop = new AbortController();
    const withdraw = new AbortController();
    let denied = false;
    let askError: unknown;
    const askQuestion = (q: NewQuestion): Promise<void> =>
      ctx.ask(q, { signal: withdraw.signal }).then(
        (answer) => {
          if (answer.value === "denied" || answer.value === "cannot") {
            denied = true;
            stop.abort();
          }
        },
        (err: unknown) => {
          if (withdraw.signal.aborted) return;
          askError = err;
          stop.abort();
        },
      );
    let asked = created.approvalUrl && created.status !== "approved" ? askQuestion(question) : Promise.resolve();
    const deadline = deps.now() + cfg.approvalTimeoutSec * 1000;
    let current = created;
    let stepUpUrl: string | undefined;
    try {
      for (;;) {
        if (denied) {
          await cancelQuietly(created.id);
          throw new ToolFailure("The person declined the payment and it was cancelled. Do not retry or look for another way to pay; report that they declined.");
        }
        if (askError) {
          await cancelQuietly(created.id);
          if (askError instanceof QuestionTimeoutError) throw new ToolFailure("Nobody answered in time and the payment was cancelled. Report that it was not approved.");
          throw askError;
        }
        if (current.status === "approved") return;
        if (["denied", "canceled", "cancelled", "expired", "failed", "submitted", "succeeded"].includes(current.status)) {
          const reasons: Record<string, string> = {
            denied: "The person denied the payment in Link.",
            canceled: "The payment was canceled.",
            cancelled: "The payment was canceled.",
            expired: "The approval window passed and the payment expired.",
            failed: "Link could not process the payment request.",
            submitted: "Link says this request was already submitted.",
            succeeded: "Link says this request was already used.",
          };
          throw new ToolFailure(`${reasons[current.status]} Do not retry on your own; report this to the person.`);
        }
        if (deps.now() > deadline) {
          await cancelQuietly(created.id);
          throw new ToolFailure("The payment was not approved within the approval window and was cancelled.");
        }
        const action = current.status === "requires_action" ? nextActionOf(current) : undefined;
        if (action && action.resolution !== "auto_resume" && action.url !== stepUpUrl) {
          stepUpUrl = action.url;
          withdraw.abort();
          await asked;
          const stepAnswer = await ctx
            .ask({ kind: "approval", prompt: `Link needs one more step before it will approve this payment: ${action.message ?? "follow the link"}${action.url ? ` Open ${action.url}` : ""}. Reply done when finished, or cannot.`, timeoutSec: Math.max(30, Math.floor((deadline - deps.now()) / 1000)) })
            .catch((err: unknown) => {
              throw err instanceof QuestionTimeoutError ? new ToolFailure("The extra Link step was not completed in time; the payment was cancelled.") : err;
            });
          if (stepAnswer.value !== "done") {
            await cancelQuietly(created.id);
            throw new ToolFailure("The person could not complete the extra Link step and the payment was cancelled.");
          }
          asked = Promise.resolve();
        }
        try {
          const next = await link.retrieve(created.id, { intervalSec: 3, timeoutSec: POLL_CHUNK_SEC, signal: stop.signal });
          if (next.status === current.status) await deps.sleep(1000);
          current = next;
        } catch (err) {
          if (stop.signal.aborted) continue;
          if (err instanceof LinkError && err.retryable) continue;
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof LinkError) return linkFailure(err);
      throw err;
    } finally {
      withdraw.abort();
      await asked;
    }
  }

  const requestPayment = defineTool(ctx, {
    name: "request_payment",
    description:
      "Pay with a one-time Link card. Creates a Link spend request for ONE exact amount and merchant, asks the person to approve it in the Link app and waits up to 30 minutes. Returns an approval_id (10 minutes, one use) for fill_payment_card. Call it from the checkout page.",
    input: {
      amount: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, "use a plain decimal like 49.99"),
      currency: z.string().regex(/^[A-Za-z]{3}$/, "3-letter code like USD"),
      merchant: z.string().min(1).max(120).describe("Merchant name as shown on the checkout."),
      url: z.string().optional().describe("Checkout URL if different from the current page."),
      line_items: z.array(lineItemSchema).max(20).optional().describe("What is being bought, as shown in the cart. unit_amount is per item."),
      allow_submit: z.boolean().optional().describe("Also ask permission to click the final purchase button."),
    },
    async run({ amount, currency, merchant, url, line_items, allow_submit }) {
      if (!link.hasSession()) throw new ToolFailure("Payments are not set up. Ask the person to run: penny-cua payments setup");
      let pageUrl: URL;
      try {
        pageUrl = new URL(url ?? (await browser.url()));
      } catch {
        throw new ToolFailure("Cannot tell which site this payment is for. Open the checkout page or pass url.");
      }
      if (!pageUrl.hostname) throw new ToolFailure("Cannot tell which site this payment is for. Open the checkout page or pass url.");
      if (pageUrl.protocol !== "https:" && !(cfg.test && pageUrl.protocol === "http:")) throw new ToolFailure("Payments only work on https pages.");
      const host = normalizeSite(pageUrl.hostname);
      if (!host) throw new ToolFailure("Cannot tell which site this payment is for. Open the checkout page or pass url.");
      const code = currency.toUpperCase();
      const minor = toMinor(amount, code);
      if (minor <= 0) throw new ToolFailure("The amount must be more than zero.");
      const items = (line_items ?? []).map((i) => ({ name: i.name, unitAmount: toMinor(i.unit_amount, code), quantity: i.quantity }));
      const itemsMinor = items.reduce((sum, i) => sum + i.unitAmount * i.quantity, 0);
      if (items.length > 0 && itemsMinor > minor) throw new ToolFailure(`The line items add up to ${formatMinor(itemsMinor, code)}, more than the total ${formatMinor(minor, code)}.`);

      await preflight(minor, code);

      const itemText = items.length > 0 ? items.map((i) => `${i.quantity} x ${i.name}`).join(", ") : "items in the cart";
      const context = `penny-cua, an autonomous browser agent, is paying ${merchant} (${host}) ${formatMinor(minor, code)} for ${itemText}. It will type this one-time card into that merchant's checkout only, after checking that the page total matches this amount. ${allow_submit ? "It may also place the order. " : "It will not place the order. "}Approve only if you asked for this purchase.`;
      let created: SpendRequest;
      try {
        created = await link.createSpendRequest({ merchantName: merchant, merchantUrl: pageUrl.origin, amount: minor, currency: code, context, lineItems: items, idempotencyKey: newId("pay") });
      } catch (err) {
        return linkFailure(err);
      }
      ctx.log("info", `Link spend request ${created.id} created: ${formatMinor(minor, code)} at ${host} (${created.status})`);

      const question: NewQuestion = {
        kind: "payment",
        prompt: `Approve paying ${amount} ${code} to ${merchant} (${host}) in the Link app${created.approvalUrl ? ` or at ${created.approvalUrl}` : ""}. ${allow_submit ? "This also lets the agent click the final purchase button. " : "The agent will fill the card but not place the order. "}Reply denied to cancel it.`,
        payment: { amount, currency: code, merchant, url: pageUrl.origin, ...(created.approvalUrl ? { approvalUrl: created.approvalUrl } : {}) },
        includeScreenshot: true,
        timeoutSec: cfg.approvalTimeoutSec,
      };
      await awaitApproval(created, question);

      const approval: Approval = { id: newId("pay"), spendRequestId: created.id, amount: minor / 10 ** exponent(code), currency: code, host, allowSubmit: Boolean(allow_submit), expiresAt: deps.now() + APPROVAL_TTL_MS, refusals: 0 };
      approvals.set(approval.id, approval);
      ctx.log("info", `payment approved in Link: ${amount} ${code} at ${host} (${approval.id})`);
      return textResult(
        `approved in Link. approval_id=${approval.id} for ${amount} ${code} at ${host}, valid 10 minutes, one use. Next: fill_payment_card.${allow_submit ? " You may pass submit_selector." : ""}`,
        { approval_id: approval.id },
      );
    },
  });

  async function pageTotal(totalSelector: string | undefined): Promise<string[]> {
    if (totalSelector) return [await browser.getText(totalSelector)];
    const raw = await browser.evalJs(TOTAL_SCRIPT);
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  }

  /** Fetches the card into a private 0600 file, reads it here and removes it. The values never leave this function except through the redactor and the browser. */
  async function takeCard(approval: Approval): Promise<CardCredentials> {
    const dir = mkdtempSync(join(tmpdir(), "penny-link-"));
    try {
      const file = join(dir, "card.json");
      const request = await link.retrieveCardToFile(approval.spendRequestId, file);
      if (request.status !== "approved") throw new ToolFailure(`Link says this payment is ${request.status}, not approved. No card was issued.`);
      const card = parseCard(JSON.parse(readFileSync(file, "utf8")));
      const grouped = card.number.replace(/(\d{4})(?=\d)/g, "$1 ");
      for (const secret of [card.number, grouped, card.cvc, `${card.expMonth.padStart(2, "0")}/${card.expYear.slice(-2)}`]) redactor.add(secret);
      return card;
    } catch (err) {
      if (err instanceof LinkError) return linkFailure(err);
      throw err;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const fillCard = defineTool(ctx, {
    name: "fill_payment_card",
    description:
      "Type the approved one-time Link card into the checkout fields after request_payment. Refuses if the approval is missing, expired, used, for another site, or the page total differs from the approved amount. Places the order only if the approval allowed it. You never see the card.",
    input: {
      approval_id: z.string(),
      field_selectors: z.record(z.string(), z.string()).describe(`Map of card field to input selector. Fields: ${CARD_FIELDS.join(", ")}. exp fills MM/YY.`),
      total_selector: z.string().optional().describe("Selector of the order total on the page (recommended)."),
      submit_selector: z.string().optional().describe("Purchase button. Only works if the approval allowed submitting."),
    },
    async run({ approval_id, field_selectors, total_selector, submit_selector }) {
      const approval = approvals.get(approval_id);
      if (!approval || approval.expiresAt <= deps.now()) {
        approvals.delete(approval_id);
        if (approval) await cancelQuietly(approval.spendRequestId);
        throw new ToolFailure("No valid payment approval (unknown, expired or already used). Call request_payment again.");
      }
      const refuse = async (reason: string, cancel = false): Promise<never> => {
        approval.refusals += 1;
        if (cancel || approval.refusals >= MAX_REFUSALS) {
          approvals.delete(approval.id);
          await cancelQuietly(approval.spendRequestId);
          await report(approval, "blocked");
          throw new ToolFailure(`${reason} The one-time card was cancelled; call request_payment again if the payment is still needed.`);
        }
        throw new ToolFailure(reason);
      };
      const unknown = Object.keys(field_selectors).filter((f) => !(CARD_FIELDS as readonly string[]).includes(f));
      if (unknown.length > 0) throw new ToolFailure(`Unknown card field(s): ${unknown.join(", ")}. Allowed: ${CARD_FIELDS.join(", ")}.`);
      if (Object.keys(field_selectors).length === 0) throw new ToolFailure("field_selectors is empty.");
      if (submit_selector && !approval.allowSubmit) {
        throw new ToolFailure("This approval does not cover placing the order. Fill the card, then ask via request_payment with allow_submit=true or let the person finish.");
      }

      const host = await currentHost(browser);
      if (!host || !hostCovers(approval.host, host)) await refuse(`The page is ${host ?? "unknown"}, but the payment was approved for ${approval.host}. Not filled.`);

      const snippets = await pageTotal(total_selector);
      const last = snippets[snippets.length - 1];
      const amounts = last ? extractAmounts(last) : [];
      const bare = last === undefined ? undefined : parseMoney(last);
      const shown = amounts[amounts.length - 1] ?? (bare === undefined ? undefined : { value: bare, codes: [] });
      if (!shown) {
        await refuse("Could not read the order total on the page. Pass total_selector pointing at the total amount, then call fill_payment_card again.");
      } else {
        if (Math.abs(shown.value - approval.amount) > tolerance(approval.amount)) {
          await refuse(`The page total is ${shown.value} but the approved amount is ${approval.amount} ${approval.currency}. Not filled. Re-check the cart, then call request_payment for the real total.`, true);
        }
        if (shown.codes.length > 0 && !shown.codes.includes(approval.currency)) {
          await refuse(`The page shows a different currency (${shown.codes.join("/")}) than approved (${approval.currency}). Not filled.`, true);
        }
      }

      for (const selector of Object.values(field_selectors)) await requireFillable(browser, selector);

      approvals.delete(approval.id);
      let card: CardCredentials;
      try {
        card = await takeCard(approval);
      } catch (err) {
        await cancelQuietly(approval.spendRequestId);
        throw err;
      }
      const values: Record<string, string | undefined> = {
        number: card.number,
        exp: `${card.expMonth.padStart(2, "0")}/${card.expYear.slice(-2)}`,
        exp_month: card.expMonth,
        exp_year: card.expYear,
        cvc: card.cvc,
        name: card.name,
        zip: card.postalCode,
        billing_address: card.line1,
      };
      const missing = Object.keys(field_selectors).filter((f) => !values[f]);
      if (missing.length > 0) {
        await cancelQuietly(approval.spendRequestId);
        throw new ToolFailure(`Link did not provide: ${missing.join(", ")}. The one-time card was cancelled.`);
      }
      try {
        for (const [field, selector] of Object.entries(field_selectors)) await browser.fill(selector, values[field] as string);
        if (submit_selector) await browser.click(submit_selector);
      } catch (err) {
        await cancelQuietly(approval.spendRequestId);
        throw err;
      }
      if (submit_selector) await report(approval, "success");
      ctx.log("info", `Link card filled for approval ${approval.id}${submit_selector ? " and order submitted" : ""}`);
      return textResult(`filled the one-time card, fields: ${Object.keys(field_selectors).join(", ")}. ${submit_selector ? "Order submitted." : "Order NOT submitted; the approval is used up."}`);
    },
  });

  return [requestPayment, fillCard];
}
