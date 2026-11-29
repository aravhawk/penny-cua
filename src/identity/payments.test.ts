import { afterEach, describe, expect, it } from "vitest";
import { fake } from "../../tests/helpers/fake.js";
import { makeTestContext, textOf, type TestContext } from "../../tests/helpers/identity.js";
import { APPROVAL_TTL_MS } from "./payments.js";
import { createIdentityTools } from "./tools.js";

let t: TestContext;
let now: number;
afterEach(() => t?.cleanup());

const CARD = { number: "4242 4242 4242 4242", exp_month: "7", exp_year: "2030", cvc: "737", name: "Alice Smith", zip: "90210" };
const SELECTORS = { number: "#cc", exp: "#exp", cvc: "#cvc", name: "#name", zip: "#zip" };

async function setup() {
  now = 1_000_000;
  t = await makeTestContext({}, (ctx) => createIdentityTools(ctx, { now: () => now }));
  t.driver.pageUrl = "https://checkout.shop.test/pay";
  t.driver.allowInputs("#cc", "#exp", "#cvc", "#name", "#zip", "#month", "#year");
  t.driver.texts.set("#total", "Total: $49.99");
  const card = await t.vault.add({ kind: "card", label: "Visa", fields: CARD });
  return card.id;
}

async function approve(extra: Record<string, unknown> = {}, amount = "49.99"): Promise<string> {
  t.answers.push({ value: "approved" });
  const res = await t.run("request_payment", { amount, currency: "usd", merchant: "Shop", ...extra });
  return res.structured?.["approval_id"] as string;
}

describe("request_payment", () => {
  it("asks for exactly that payment with a screenshot and returns a single-use approval", async () => {
    await setup();
    const res = await t.run("request_payment", { amount: "49.99", currency: "usd", merchant: "Shop Inc" }).catch(() => undefined);
    expect(res?.isError).toBe(true);
    t.answers.push({ value: "approved" });
    const ok = await t.run("request_payment", { amount: "49.99", currency: "usd", merchant: "Shop Inc" });
    expect(t.asks.at(-1)).toMatchObject({ kind: "payment", includeScreenshot: true, payment: { amount: "49.99", currency: "USD", merchant: "Shop Inc", url: "https://checkout.shop.test" } });
    expect(t.asks.at(-1)?.prompt).toMatch(/Approve paying 49.99 USD to Shop Inc \(checkout.shop.test\)\?.*not place the order/);
    expect(textOf(ok)).toMatch(/approved. approval_id=pay_\w+ for 49.99 USD at checkout.shop.test, valid 10 minutes, one use/);
  });

  it("treats anything but approved as a refusal", async () => {
    await setup();
    t.answers.push({ value: "denied" });
    const res = await t.run("request_payment", { amount: "10", currency: "EUR", merchant: "Shop" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/declined/);
  });

  it("validates amount and currency formats", async () => {
    await setup();
    expect(textOf(await t.run("request_payment", { amount: "49,99", currency: "USD", merchant: "S" }))).toMatch(/Invalid arguments: amount/);
    expect(textOf(await t.run("request_payment", { amount: "49.99", currency: "US", merchant: "S" }))).toMatch(/Invalid arguments: currency/);
  });

  it("needs a known merchant host", async () => {
    await setup();
    t.driver.pageUrl = "about:blank";
    expect(textOf(await t.run("request_payment", { amount: "1", currency: "USD", merchant: "S" }))).toMatch(/Cannot tell which site/);
    t.answers.push({ value: "approved" });
    expect((await t.run("request_payment", { amount: "1", currency: "USD", merchant: "S", url: "https://pay.example.com/x" })).isError).toBeUndefined();
  });
});

describe("fill_card", () => {
  it("fills the card after verifying host and total, burns the approval and does not submit", async () => {
    const id = await setup();
    const approval = await approve();
    const res = await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total", submit_selector: undefined });
    expect(textOf(res)).toBe('filled card "Visa" fields: number, exp, cvc, name, zip. Order NOT submitted; the approval is used up.');
    expect(t.driver.callsTo("fill")).toEqual([["#cc", "4242 4242 4242 4242"], ["#exp", "07/30"], ["#cvc", "737"], ["#name", "Alice Smith"], ["#zip", "90210"]]);
    expect(t.driver.callsTo("click")).toEqual([]);
    const again = await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toMatch(/No valid payment approval/);
    expect(t.driver.callsTo("fill")).toHaveLength(5);
  });

  it("supports separate month and year fields", async () => {
    const id = await setup();
    const approval = await approve();
    await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: { number: "#cc", exp_month: "#month", exp_year: "#year" }, total_selector: "#total" });
    expect(t.driver.callsTo("fill")).toEqual([["#cc", "4242 4242 4242 4242"], ["#month", "7"], ["#year", "2030"]]);
  });

  it("refuses when the page total differs beyond tolerance, but accepts rounding", async () => {
    const id = await setup();
    const approval = await approve();
    t.driver.texts.set("#total", "Total: $59.99");
    const res = await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/page total is 59.99 but the approved amount is 49.99 USD/);
    expect(t.driver.callsTo("fill")).toEqual([]);
    t.driver.texts.set("#total", "Order total $51.00");
    expect((await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" })).isError).toBe(true);
    t.driver.texts.set("#total", "Order total $50.00");
    expect((await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" })).isError).toBeUndefined();
  });

  it("refuses a currency that differs from the approval", async () => {
    const id = await setup();
    const approval = await approve();
    t.driver.texts.set("#total", "Total 49.99 EUR");
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" }))).toMatch(/different currency \(EUR\)/);
  });

  it("refuses on the wrong merchant host", async () => {
    const id = await setup();
    const approval = await approve();
    t.driver.pageUrl = "https://checkout.shop.test.evil.io/pay";
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" }))).toMatch(/approved for checkout.shop.test. Not filled/);
    t.driver.pageUrl = "https://checkout.shop.test/pay/confirm";
    expect((await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" })).isError).toBeUndefined();
  });

  it("refuses expired, unknown and exhausted approvals", async () => {
    const id = await setup();
    const approval = await approve();
    now += APPROVAL_TTL_MS + 1;
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" }))).toMatch(/expired or already used/);
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: "pay_bogus", field_selectors: SELECTORS }))).toMatch(/No valid payment approval/);
    const fresh = await approve();
    t.driver.texts.set("#total", "Total: $99.00");
    for (let i = 0; i < 5; i++) await t.run("fill_card", { secret_id: id, approval_id: fresh, field_selectors: SELECTORS, total_selector: "#total" });
    t.driver.texts.set("#total", "Total: $49.99");
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: fresh, field_selectors: SELECTORS, total_selector: "#total" }))).toMatch(/No valid payment approval/);
  });

  it("reads the total heuristically when no selector is given, and refuses if it cannot", async () => {
    const id = await setup();
    const approval = await approve();
    t.driver.onEval = (script) => (script.includes("grand\\s+total") ? [] : undefined);
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS }))).toMatch(/Could not read the order total.*total_selector/);
    t.driver.onEval = (script) => (script.includes("grand\\s+total") ? ["Subtotal $40.00 Total $49.99".replace("Subtotal $40.00 ", "")] : undefined);
    expect((await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS })).isError).toBeUndefined();
  });

  it("never submits unless the approval covered it", async () => {
    const id = await setup();
    const plain = await approve();
    const denied = await t.run("fill_card", { secret_id: id, approval_id: plain, field_selectors: SELECTORS, total_selector: "#total", submit_selector: "#buy" });
    expect(textOf(denied)).toMatch(/does not cover placing the order/);
    expect(t.driver.calls.filter((c) => c.method === "fill" || c.method === "click")).toEqual([]);
    const granted = await approve({ allow_submit: true });
    expect(t.asks.at(-1)?.prompt).toMatch(/click the final purchase button/);
    const res = await t.run("fill_card", { secret_id: id, approval_id: granted, field_selectors: SELECTORS, total_selector: "#total", submit_selector: "#buy" });
    expect(textOf(res)).toMatch(/Order submitted/);
    expect(t.driver.callsTo("click")).toEqual([["#buy"]]);
  });

  it("validates card secret, field names and selectors", async () => {
    const id = await setup();
    const approval = await approve();
    const login = await t.vault.add({ kind: "login", label: "L", fields: { password: fake("login") } });
    expect(textOf(await t.run("fill_card", { secret_id: login.id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" }))).toMatch(/must be a saved card/);
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: { pin: "#x" }, total_selector: "#total" }))).toMatch(/Unknown card field/);
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: {}, total_selector: "#total" }))).toMatch(/empty/);
    expect(textOf(await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: { number: "#nope" }, total_selector: "#total" }))).toMatch(/No element matches/);
    expect(t.driver.callsTo("fill")).toEqual([]);
    expect((await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: { number: "#cc" }, total_selector: "#total" })).isError).toBeUndefined();
  });

  it("registers card values with the redactor", async () => {
    const id = await setup();
    const approval = await approve();
    await t.run("fill_card", { secret_id: id, approval_id: approval, field_selectors: SELECTORS, total_selector: "#total" });
    expect(t.redactor.redact("n=4242 4242 4242 4242 e=07/30")).toBe("n=[REDACTED] e=[REDACTED]");
  });
});
