import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_TOTP_SEED } from "../../tests/helpers/fake.js";
import { plantLegacyCard } from "../../tests/helpers/legacy-card.js";
import { makeFakeLink, type FakeLink } from "../../tests/helpers/link.js";
import { makeTestContext, textOf, type TestContext } from "../../tests/helpers/identity.js";
import type { CaptchaProvider } from "./captcha/types.js";
import type { Mailbox } from "./email/types.js";
import { createIdentityTools } from "./tools.js";

let t: TestContext;
let fl: FakeLink | undefined;
afterEach(() => {
  t?.cleanup();
  fl?.cleanup();
  fl = undefined;
});

const SECRETS = {
  username: "alice.private@example.com",
  password: "Zx9#-leak-canary-Password",
  seed: FAKE_TOTP_SEED,
  cardNumber: "5555 4444 3333 1111",
  cardCvc: "9137",
  cardName: "Alice Canary Smith",
  apiKey: "sk_live_leak_canary_0123456789",
  note: "the vault note canary text",
};

const mailbox: Mailbox = {
  kind: "imap",
  fetchRecent: async () => [{ id: "1", from: "x@acme.test", subject: "Your code", date: new Date(), text: "Your verification code is 246801", html: '<a href="https://acme.test/verify?token=abcdefghijklmnopqrstuvwxyz">Verify</a>' }],
};
const provider: CaptchaProvider = { name: "fake", supports: () => true, estimateCostUsd: () => 0.003, solve: async () => ({ token: "CAPTCHA-TOKEN-CANARY-123456", costUsd: 0.002 }) };

describe("no tool ever reveals a vault secret", () => {
  it("scans every tool result, log line, human question and redacted echo", async () => {
    const link = (fl = makeFakeLink({ statuses: ["pending_approval", "approved"], card: { number: SECRETS.cardNumber.replace(/ /g, ""), cvc: SECRETS.cardCvc, exp_month: "11", exp_year: "2031", billing_address: { name: SECRETS.cardName } } }));
    t = await makeTestContext({ captcha: { builtinAttempts: 0, hitlFallback: true } }, (ctx) => createIdentityTools(ctx, { mailbox, captchaProviders: [provider], sleep: async () => {}, link: link.cli }));
    t.driver.pageUrl = "https://acme.test/login";
    t.driver.allowInputs("#user", "#pass", "#code", "#cc", "#exp", "#cvc", "#name", "#key");
    t.driver.texts.set("#total", "Total $25.00");
    t.driver.onEval = (script) => (script.includes("detections") ? { url: "https://acme.test/login", detections: [{ kind: "hcaptcha", siteKey: "HK" }] } : script.includes("h-captcha-response") ? { fields: 1, callbacks: 0 } : undefined);

    const login = await t.vault.add({ kind: "login", label: "Acme", site: "acme.test", fields: { username: SECRETS.username, password: SECRETS.password, totp: SECRETS.seed } });
    const card = await plantLegacyCard(t.vault, { number: SECRETS.cardNumber, cvc: SECRETS.cardCvc, name: SECRETS.cardName, exp_month: "11", exp_year: "2031" });
    const key = await t.vault.add({ kind: "api_key", label: "Key", site: "acme.test", fields: { key: SECRETS.apiKey } });
    const note = await t.vault.add({ kind: "note", label: "Note", fields: { text: SECRETS.note } });

    const runs: [string, Record<string, unknown>][] = [
      ["vault_search", {}],
      ["vault_search", { query: "Acme" }],
      ["fill_secret", { secret_id: login.id, field: "username", selector: "#user" }],
      ["fill_secret", { secret_id: login.id, field: "password", selector: "#pass", submit: true }],
      ["fill_secret", { secret_id: login.id, field: "totp", selector: "#code" }],
      ["fill_secret", { secret_id: key.id, field: "key", selector: "#key", mode: "type" }],
      ["fill_secret", { secret_id: note.id, field: "text", selector: "#key" }],
      ["fill_secret", { secret_id: card, field: "number", selector: "#cc" }],
      ["fill_secret", { secret_id: login.id, field: "nope", selector: "#pass" }],
      ["fill_totp", { secret_id: login.id, selector: "#code" }],
      ["sign_in", { site: "acme.test", username_selector: "#user", password_selector: "#pass", totp_selector: "#code", submit_selector: "#go" }],
      ["generate_secret", { label: "New", username: "new.user@example.com", selector: "#pass", confirm_selector: "#key" }],
      ["save_login", { secret_id: login.id, label: "Acme main" }],
      ["get_email_code", {}],
      ["get_email_link", {}],
      ["solve_captcha", {}],
    ];
    for (const [name, args] of runs) await t.run(name, args);

    const approval = (await t.run("request_payment", { amount: "25.00", currency: "USD", merchant: "Acme" })).structured?.["approval_id"];
    expect(approval).toBeTruthy();
    await t.run("fill_payment_card", { approval_id: approval, field_selectors: { number: "#cc", exp: "#exp", cvc: "#cvc", name: "#name" }, total_selector: "#total" });

    t.driver.fillError = new Error(`driver exploded while typing "${SECRETS.password}" / ${SECRETS.cardNumber} / ${SECRETS.apiKey}`);
    for (const args of [{ secret_id: login.id, field: "password", selector: "#pass" }, { secret_id: key.id, field: "key", selector: "#key" }]) {
      const res = await t.run("fill_secret", args);
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("[REDACTED]");
    }

    const generated = (await t.vault.list({ query: "New" }))[0]!;
    const generatedPassword = await t.vault.getField(generated.id, "password");

    const seen = t.observed();
    const canaries = [...Object.values(SECRETS), generatedPassword, "alice.private", "new.user@example.com"];
    for (const canary of canaries) {
      expect(seen, `leaked: ${canary}`).not.toContain(canary);
      expect(seen).not.toContain(canary.replace(/ /g, ""));
    }
    expect(seen).not.toContain("CAPTCHA-TOKEN-CANARY");
    expect(t.driver.callsTo("fill").some((c) => c[1] === SECRETS.password)).toBe(true);
    expect(t.driver.callsTo("fill").some((c) => c[1] === SECRETS.cardNumber.replace(/ /g, ""))).toBe(true);
    for (const canary of [SECRETS.password, SECRETS.cardNumber, SECRETS.apiKey, generatedPassword]) {
      expect(t.redactor.redact(`echo ${canary}`)).toBe("echo [REDACTED]");
    }
  });

  it("registers every vault plaintext with the redactor when the tools are created", async () => {
    t = await makeTestContext({}, (ctx) => createIdentityTools(ctx));
    await t.vault.add({ kind: "login", label: "Pre-existing", site: "x.test", fields: { password: "pre-existing-secret-1" } });
    const spy = vi.spyOn(t.vault, "registerRedactions");
    t.tool("vault_search");
    await t.run("vault_search", { site: "x.test" });
    expect(spy).toHaveBeenCalledWith(t.redactor);
    expect(t.redactor.redact("pre-existing-secret-1")).toBe("[REDACTED]");
  });
});

describe("tool contract", () => {
  it("exposes the documented tool names with zod shapes and short descriptions", async () => {
    t = await makeTestContext({}, (ctx) => createIdentityTools(ctx));
    const names = ["vault_search", "fill_secret", "fill_totp", "generate_secret", "save_login", "sign_in", "get_email_code", "get_email_link", "solve_captcha", "request_payment", "fill_payment_card"];
    expect(createIdentityTools(t.ctx).map((d) => d.name)).toEqual(names);
    for (const def of createIdentityTools(t.ctx)) {
      expect(def.description.length).toBeLessThan(330);
      expect(Object.keys(def.input).length).toBeGreaterThan(0);
    }
  });
});
