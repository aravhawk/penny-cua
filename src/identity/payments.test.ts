import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestContext, textOf, type TestContext } from "../../tests/helpers/identity.js";
import { FAKE_CARD, makeFakeLink, type FakeLink } from "../../tests/helpers/link.js";
import type { ConfigInput } from "../config/schema.js";
import { APPROVAL_TTL_MS } from "./payments.js";
import { createIdentityTools } from "./tools.js";

let t: TestContext;
let fl: FakeLink;
let now: number;
afterEach(() => {
  t?.cleanup();
  fl?.cleanup();
});

const SELECTORS = { number: "#cc", exp: "#exp", cvc: "#cvc", name: "#name", zip: "#zip" };
const PAN_SPACED = "4000 0099 9001 984";

async function setup(linkState: Record<string, unknown> = { statuses: ["pending_approval", "approved"] }, config: ConfigInput = {}, opts: { session?: boolean; test?: boolean } = {}) {
  now = 1_000_000;
  fl = makeFakeLink(linkState, opts);
  t = await makeTestContext(config, (ctx) => createIdentityTools(ctx, { now: () => now, sleep: async () => {}, link: fl.cli }));
  t.driver.pageUrl = "https://checkout.shop.test/pay";
  t.driver.allowInputs("#cc", "#exp", "#cvc", "#name", "#zip", "#month", "#year", "#addr");
  t.driver.texts.set("#total", "Total: $49.99");
}

const pay = (extra: Record<string, unknown> = {}) => t.run("request_payment", { amount: "49.99", currency: "usd", merchant: "Shop Inc", ...extra });

async function approve(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await pay(extra);
  expect(res.isError, textOf(res)).toBeUndefined();
  return res.structured?.["approval_id"] as string;
}

const fill = (approval: string, extra: Record<string, unknown> = {}) => t.run("fill_payment_card", { approval_id: approval, field_selectors: SELECTORS, total_selector: "#total", ...extra });

describe("request_payment", () => {
  it("creates a spend request for the page origin, asks for approval in Link and returns a single-use approval", async () => {
    await setup();
    const res = await pay({ line_items: [{ name: "Blue shoes", unit_amount: "24.99", quantity: 2 }] });
    expect(textOf(res)).toMatch(/approved in Link. approval_id=pay_\w+ for 49.99 USD at checkout.shop.test, valid 10 minutes, one use. Next: fill_payment_card/);
    const argv = fl.callsTo("spend-request", "create")[0] as string[];
    const arg = (flag: string) => argv[argv.indexOf(flag) + 1] as string;
    expect(arg("--merchant-name")).toBe("Shop Inc");
    expect(arg("--merchant-url")).toBe("https://checkout.shop.test");
    expect(arg("--amount")).toBe("4999");
    expect(arg("--currency")).toBe("usd");
    expect(arg("--total")).toBe("type:total,display_text:Total,amount:4999");
    expect(arg("--line-item")).toBe("name:Blue shoes,unit_amount:2499,quantity:2");
    expect(arg("--context").length).toBeGreaterThanOrEqual(100);
    expect(arg("--context")).toMatch(/Shop Inc.*checkout.shop.test.*49.99 USD.*2 x Blue shoes/);
    expect(argv).toContain("--request-approval");
    expect(argv).not.toContain("--test");
    expect(t.asks[0]).toMatchObject({ kind: "payment", includeScreenshot: true, timeoutSec: 1800, payment: { amount: "49.99", currency: "USD", merchant: "Shop Inc", url: "https://checkout.shop.test", approvalUrl: "https://link.com/approve/lsrq_fake1" } });
    expect(t.asks[0]?.prompt).toMatch(/in the Link app or at https:\/\/link.com\/approve\/lsrq_fake1.*not place the order.*denied to cancel/);
    expect(t.withdrawn).toHaveLength(1);
    expect(fl.state()["canceledCount"]).toBeUndefined();
  });

  it("creates testmode requests when payments.test is set", async () => {
    await setup({ statuses: ["approved"] }, { payments: { test: true } }, { test: true });
    await pay();
    expect(fl.callsTo("spend-request", "create")[0]).toContain("--test");
  });

  it("does not ask when Link already approved the request", async () => {
    await setup({ createStatus: "approved", statuses: ["approved"] });
    await approve();
    expect(t.asks).toHaveLength(0);
  });

  it("never takes a chat answer for approval, and cancels when Link never approves", async () => {
    await setup({ statuses: ["pending_approval"] }, { payments: { approvalTimeoutSec: 60 } });
    let calls = 0;
    const clock = vi.fn(() => now + 20_000 * ++calls);
    const link = fl.cli;
    t.cleanup();
    t = await makeTestContext({ payments: { approvalTimeoutSec: 60 } }, (ctx) => createIdentityTools(ctx, { now: clock, sleep: async () => {}, link }));
    t.driver.pageUrl = "https://checkout.shop.test/pay";
    const p = pay();
    await vi.waitFor(() => expect(t.held()).toHaveLength(1));
    t.reply("approved");
    const res = await p;
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/not approved within the approval window and was cancelled/);
    expect(fl.state()["canceledCount"]).toBe(1);
  });

  it("cancels the spend request when the person denies in chat", async () => {
    await setup({ statuses: ["pending_approval"] });
    const p = pay();
    await vi.waitFor(() => expect(t.held()).toHaveLength(1));
    t.reply("denied");
    const res = await p;
    expect(textOf(res)).toMatch(/declined the payment and it was cancelled/);
    expect(fl.state()["canceledCount"]).toBe(1);
    expect(fl.callsTo("spend-request", "retrieve").some((a) => a.includes("--include"))).toBe(false);
  });

  it.each([
    ["denied", /denied the payment in Link/],
    ["expired", /approval window passed/],
    ["canceled", /was canceled/],
    ["failed", /could not process/],
    ["submitted", /already submitted/],
  ])("stops on a %s spend request without fetching a card", async (status, message) => {
    await setup({ statuses: ["pending_approval", status] });
    const res = await pay();
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(message);
    expect(fl.callsTo("spend-request", "retrieve").some((a) => a.includes("--include"))).toBe(false);
    expect(t.driver.callsTo("fill")).toEqual([]);
  });

  it("keeps waiting through an automatic step-up", async () => {
    await setup({ statuses: [{ status: "requires_action", status_details: { requires_action: { next_action: { resolution: "auto_resume", action_url: "https://link.com/x" } } } }, "approved"] });
    expect((await pay()).isError).toBeUndefined();
    expect(t.asks.map((q) => q.kind)).toEqual(["payment"]);
  });

  it("shows a manual step-up to the person and waits for them", async () => {
    await setup({
      statuses: [{ status: "requires_action", status_details: { requires_action: { next_action: { resolution: "manual", display_message: "Confirm your identity", action_url: "https://link.com/verify" } } } }, "approved"],
    });
    t.answers.push({ value: "done" });
    const res = await pay();
    expect(res.isError, textOf(res)).toBeUndefined();
    const step = t.asks.find((q) => q.kind === "approval");
    expect(step?.prompt).toMatch(/Confirm your identity.*https:\/\/link.com\/verify.*done/);
    expect(t.withdrawn.map((q) => q.kind)).toEqual(["payment"]);
  });

  it("cancels when the person cannot complete the step-up", async () => {
    await setup({ statuses: [{ status: "requires_action", status_details: { requires_action: { next_action: { resolution: "manual", display_message: "Verify", action_url: "https://link.com/verify" } } } }] });
    t.answers.push({ value: "cannot" });
    expect(textOf(await pay())).toMatch(/could not complete the extra Link step/);
    expect(fl.state()["canceledCount"]).toBe(1);
  });

  it("keeps polling when link-cli's own poll window ends", async () => {
    await setup({ statuses: ["pending_approval", "approved"], pollTimeout: 2 });
    expect((await pay()).isError).toBeUndefined();
  });

  it("explains that Link is not set up", async () => {
    await setup({}, {}, { session: false });
    expect(textOf(await pay())).toMatch(/Payments are not set up.*penny-cua payments setup/);
    fl.cleanup();
    fl = makeFakeLink({ authenticated: false });
    t.cleanup();
    t = await makeTestContext({}, (ctx) => createIdentityTools(ctx, { link: fl.cli }));
    t.driver.pageUrl = "https://checkout.shop.test/pay";
    expect(textOf(await pay())).toMatch(/Link is not signed in/);
  });

  it("refuses accounts outside the US and Canada, unverified accounts and over-limit amounts", async () => {
    await setup({ userInfo: { address: { country: "gb" } } });
    expect(textOf(await pay())).toMatch(/US and Canadian accounts only; this account is in GB/);
    fl.patch({ userInfo: { address: { country: "us" }, agent_wallet_verification_requirement: { status: "required", action_url: "https://link.com/verify" } } });
    expect(textOf(await pay())).toMatch(/verify their account first: https:\/\/link.com\/verify/);
    fl.patch({ userInfo: { address: { country: "us" }, agent_wallet_spend_limits: { per_transaction: { limit: 50000 }, daily: { limit: 50000, used: 48000, remaining: 2000 } } } });
    expect(textOf(await pay())).toMatch(/Only 20.00 USD is left of the Link daily limit.*49.99 USD/);
    expect(textOf(await pay({ amount: "500.01" }))).toMatch(/500.01 USD is over the Link limit of 500.00 USD per payment/);
    expect(fl.callsTo("spend-request", "create")).toEqual([]);
  });

  it("passes link-cli's own errors on", async () => {
    await setup({ createError: { code: "DAILY_LIMIT", message: "Daily spend limit reached" } });
    expect(textOf(await pay())).toBe("Link said: Daily spend limit reached");
  });

  it("validates the amount, currency, merchant page and line items", async () => {
    await setup();
    expect(textOf(await pay({ amount: "49,99" }))).toMatch(/Invalid arguments: amount/);
    expect(textOf(await pay({ currency: "US" }))).toMatch(/Invalid arguments: currency/);
    expect(textOf(await pay({ amount: "0" }))).toMatch(/more than zero/);
    expect(textOf(await pay({ currency: "JPY", amount: "10.5" }))).toMatch(/JPY has 0 decimal places/);
    expect(textOf(await pay({ line_items: [{ name: "x", unit_amount: "60.00", quantity: 1 }] }))).toMatch(/line items add up to 60.00 USD, more than the total 49.99 USD/);
    t.driver.pageUrl = "about:blank";
    expect(textOf(await pay())).toMatch(/Cannot tell which site/);
    t.driver.pageUrl = "http://checkout.shop.test/pay";
    expect(textOf(await pay())).toMatch(/only work on https/);
    expect(fl.callsTo("spend-request", "create")).toEqual([]);
    t.driver.pageUrl = "about:blank";
    fl.patch({ statuses: ["approved"] });
    expect((await pay({ url: "https://pay.example.com/x" })).isError).toBeUndefined();
    expect((fl.callsTo("spend-request", "create")[0] as string[])).toContain("https://pay.example.com");
  });

  it("charges zero-decimal currencies in whole units", async () => {
    await setup({ statuses: ["approved"], userInfo: { address: { country: "us" } } });
    await pay({ amount: "5000", currency: "jpy" });
    const argv = fl.callsTo("spend-request", "create")[0] as string[];
    expect(argv[argv.indexOf("--amount") + 1]).toBe("5000");
  });
});

describe("fill_payment_card", () => {
  it("fetches the card into a private file, types it after verifying host and total, deletes the file and burns the approval", async () => {
    await setup();
    const approval = await approve();
    const res = await fill(approval);
    expect(textOf(res)).toBe("filled the one-time card, fields: number, exp, cvc, name, zip. Order NOT submitted; the approval is used up.");
    expect(t.driver.callsTo("fill")).toEqual([["#cc", FAKE_CARD.number], ["#exp", "07/30"], ["#cvc", "737"], ["#name", "Alice Smith"], ["#zip", "90210"]]);
    expect(t.driver.callsTo("click")).toEqual([]);
    const cardFile = fl.state()["cardFile"] as string;
    expect(cardFile).toBeTruthy();
    expect(existsSync(cardFile)).toBe(false);
    expect(existsSync(cardFile.replace(/\/card.json$/, ""))).toBe(false);
    const fetch = fl.callsTo("spend-request", "retrieve").at(-1) as string[];
    expect(fetch).toEqual(expect.arrayContaining(["--include", "card", "--output-file", cardFile]));
    const again = await fill(approval);
    expect(again.isError).toBe(true);
    expect(textOf(again)).toMatch(/No valid payment approval/);
    expect(t.driver.callsTo("fill")).toHaveLength(5);
  });

  it("registers the card with the redactor and never shows it to the agent or the logs", async () => {
    await setup();
    const approval = await approve();
    await fill(approval);
    expect(t.redactor.redact(`n=${FAKE_CARD.number} s=${PAN_SPACED.replace(/ /g, "")} g=4000 0099 9000 1984 e=07/30 c=${FAKE_CARD.cvc.padEnd(4, "0")}`)).toBe("n=[REDACTED] s=400000999001984 g=[REDACTED] e=[REDACTED] c=7370");
    expect(t.observed()).not.toContain(FAKE_CARD.number);
  });

  it("supports separate month and year fields and the billing address", async () => {
    await setup();
    const approval = await approve();
    await fill(approval, { field_selectors: { number: "#cc", exp_month: "#month", exp_year: "#year", billing_address: "#addr" } });
    expect(t.driver.callsTo("fill")).toEqual([["#cc", FAKE_CARD.number], ["#month", "7"], ["#year", "2030"], ["#addr", "1 Main St"]]);
  });

  it("refuses a page total beyond 0.5% and cancels the card, but accepts rounding", async () => {
    await setup();
    const first = await approve();
    t.driver.texts.set("#total", "Total: $59.99");
    const res = await fill(first);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/page total is 59.99 but the approved amount is 49.99 USD.*card was cancelled/);
    expect(t.driver.callsTo("fill")).toEqual([]);
    expect(fl.callsTo("spend-request", "retrieve").some((a) => a.includes("--include"))).toBe(false);
    expect(fl.state()["canceledCount"]).toBe(1);
    expect(textOf(await fill(first))).toMatch(/No valid payment approval/);

    fl.patch({ statuses: ["approved"], canceledCount: 0 });
    const second = await approve();
    t.driver.texts.set("#total", "Order total $50.00");
    expect((await fill(second)).isError).toBeUndefined();
  });

  it("refuses a currency that differs from the approval", async () => {
    await setup();
    const approval = await approve();
    t.driver.texts.set("#total", "Total 49.99 EUR");
    expect(textOf(await fill(approval))).toMatch(/different currency \(EUR\)/);
    expect(fl.state()["canceledCount"]).toBe(1);
  });

  it("refuses on the wrong merchant host, without burning the approval", async () => {
    await setup();
    const approval = await approve();
    t.driver.pageUrl = "https://checkout.shop.test.evil.io/pay";
    expect(textOf(await fill(approval))).toMatch(/approved for checkout.shop.test. Not filled/);
    expect(fl.callsTo("spend-request", "retrieve").some((a) => a.includes("--include"))).toBe(false);
    t.driver.pageUrl = "https://checkout.shop.test/pay/confirm";
    expect((await fill(approval)).isError).toBeUndefined();
  });

  it("cancels the card after five refusals", async () => {
    await setup();
    const approval = await approve();
    t.driver.pageUrl = "https://elsewhere.test/";
    for (let i = 0; i < 5; i++) await fill(approval);
    expect(fl.state()["canceledCount"]).toBe(1);
    t.driver.pageUrl = "https://checkout.shop.test/pay";
    expect(textOf(await fill(approval))).toMatch(/No valid payment approval/);
  });

  it("refuses expired and unknown approvals, and cancels the unused card", async () => {
    await setup();
    const approval = await approve();
    now += APPROVAL_TTL_MS + 1;
    expect(textOf(await fill(approval))).toMatch(/expired or already used/);
    expect(fl.state()["canceledCount"]).toBe(1);
    expect(textOf(await fill("pay_bogus"))).toMatch(/No valid payment approval/);
  });

  it("reads the total heuristically when no selector is given, and refuses if it cannot", async () => {
    await setup();
    const approval = await approve();
    t.driver.onEval = (script) => (script.includes("grand\\s+total") ? [] : undefined);
    expect(textOf(await fill(approval, { total_selector: undefined }))).toMatch(/Could not read the order total.*total_selector/);
    t.driver.onEval = (script) => (script.includes("grand\\s+total") ? ["Total $49.99"] : undefined);
    expect((await fill(approval, { total_selector: undefined })).isError).toBeUndefined();
  });

  it("never submits unless the approval covered it", async () => {
    await setup();
    const plain = await approve();
    expect(textOf(await fill(plain, { submit_selector: "#buy" }))).toMatch(/does not cover placing the order/);
    expect(t.driver.calls.filter((c) => c.method === "fill" || c.method === "click")).toEqual([]);
    fl.patch({ statuses: ["approved"] });
    const granted = await approve({ allow_submit: true });
    expect(t.asks.at(-1)?.prompt).toMatch(/click the final purchase button/);
    expect(textOf(await fill(granted, { submit_selector: "#buy" }))).toMatch(/Order submitted/);
    expect(t.driver.callsTo("click")).toEqual([["#buy"]]);
  });

  it("validates field names and selectors before fetching a card", async () => {
    await setup();
    const approval = await approve();
    expect(textOf(await fill(approval, { field_selectors: { pin: "#x" } }))).toMatch(/Unknown card field/);
    expect(textOf(await fill(approval, { field_selectors: {} }))).toMatch(/empty/);
    expect(textOf(await fill(approval, { field_selectors: { number: "#nope" } }))).toMatch(/No element matches/);
    expect(fl.callsTo("spend-request", "retrieve").some((a) => a.includes("--include"))).toBe(false);
    expect((await fill(approval, { field_selectors: { number: "#cc" } })).isError).toBeUndefined();
  });

  it("does not trust a card Link has not approved", async () => {
    await setup({ statuses: ["approved", "denied"] });
    const approval = await approve();
    fl.patch({ statuses: ["denied"] });
    const res = await fill(approval);
    expect(textOf(res)).toMatch(/payment is denied, not approved. No card was issued/);
    expect(t.driver.callsTo("fill")).toEqual([]);
    expect(fl.state()["canceledCount"]).toBe(1);
  });

  it("cancels the card and scrubs it from the error when the browser fails", async () => {
    await setup();
    const approval = await approve();
    t.driver.fillError = new Error(`driver exploded typing ${FAKE_CARD.number}`);
    const res = await fill(approval);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("[REDACTED]");
    expect(textOf(res)).not.toContain(FAKE_CARD.number);
    expect(t.logs.join()).not.toContain(FAKE_CARD.number);
    expect(fl.state()["canceledCount"]).toBe(1);
  });

  it("cancels the card when Link omits a field the page needs", async () => {
    await setup({ statuses: ["pending_approval", "approved"], card: { number: "4000009990001984", cvc: "737", exp_month: "7", exp_year: "2030" } });
    const approval = await approve();
    expect(textOf(await fill(approval))).toMatch(/Link did not provide: name, zip. The one-time card was cancelled/);
    expect(t.driver.callsTo("fill")).toEqual([]);
    expect(fl.state()["canceledCount"]).toBe(1);
  });

  it("reports outcomes to Link only when enabled", async () => {
    await setup({ statuses: ["pending_approval", "approved"] }, { payments: { reportOutcomes: true } });
    const approval = await approve({ allow_submit: true });
    await fill(approval, { submit_selector: "#buy" });
    expect(fl.callsTo("report")[0]).toEqual(["report", "--domain", "checkout.shop.test", "--outcome", "success", "--spend-request-id", "lsrq_fake1", "--format", "json"]);
    t.cleanup();
    fl.cleanup();
    await setup();
    const quiet = await approve();
    await fill(quiet);
    expect(fl.callsTo("report")).toEqual([]);
  });
});
