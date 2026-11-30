import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_CARD, makeFakeLink, type FakeLink } from "../../tests/helpers/link.js";
import { LinkCli, LinkError, flagValue, nextActionOf, parseCard, type LinkRunner } from "./link-cli.js";

let fl: FakeLink;
afterEach(() => fl?.cleanup());

const create = (link: FakeLink, extra: Record<string, unknown> = {}) =>
  link.cli.createSpendRequest({ merchantName: "Shop, Inc: Store", merchantUrl: "https://shop.test", amount: 4999, currency: "USD", context: "x".repeat(120), lineItems: [{ name: "Blue: shoes, size 9", unitAmount: 2500, quantity: 2 }], idempotencyKey: "idem1", ...extra });

describe("LinkCli", () => {
  it("runs with penny-cua's own auth file and no update notices, and reads the version", async () => {
    fl = makeFakeLink();
    expect(await fl.cli.version()).toBe("1.6.0");
    await fl.cli.userInfo();
    expect(fl.calls().at(-1)).toMatchObject({ authFile: fl.authFile, update: "1" });
  });

  it("reports not installed when the binary cannot run", async () => {
    const cli = new LinkCli({ binary: "/nonexistent/link-cli", authFile: "/tmp/none/auth.json" });
    await expect(cli.userInfo()).rejects.toMatchObject({ linkCode: "NOT_INSTALLED" });
    expect(await cli.version()).toBeUndefined();
  });

  it("reads auth status, treating not-authenticated as a plain false", async () => {
    fl = makeFakeLink({ authenticated: false });
    expect(await fl.cli.authStatus()).toEqual({ authenticated: false });
    fl.patch({ authenticated: true });
    expect(await fl.cli.authStatus()).toMatchObject({ authenticated: true });
  });

  it("logs in with payment scope only and returns the URL and phrase", async () => {
    fl = makeFakeLink({ authenticated: false, loginPolls: true });
    expect(await fl.cli.login("penny-cua")).toEqual({ verificationUrl: "https://link.com/device", phrase: "blue-otter-seven" });
    expect(fl.callsTo("auth", "login")[0]).toEqual(["auth", "login", "--client-name", "penny-cua", "--no-financial-insights", "--format", "json"]);
  });

  it("polls auth status until the person confirms", async () => {
    fl = makeFakeLink({ authenticated: false, pending: true, authAfterPolls: 2 });
    const first = await fl.cli.authStatus({ intervalSec: 1, maxAttempts: 1, timeoutSec: 5 });
    expect(first).toMatchObject({ authenticated: false, pending: true, phrase: "blue-otter-seven" });
    expect(await fl.cli.authStatus({ intervalSec: 1, maxAttempts: 1, timeoutSec: 5 })).toMatchObject({ authenticated: true });
  });

  it("logs out", async () => {
    fl = makeFakeLink();
    await fl.cli.logout();
    expect((await fl.cli.authStatus()).authenticated).toBe(false);
  });

  it("reads limits, country and verification from user-info", async () => {
    fl = makeFakeLink({ userInfo: { address: { country: "ca" }, agent_wallet_spend_limits: { per_transaction: { limit: 50000 }, daily: { limit: 500000, used: 120000, remaining: 380000 } }, agent_wallet_verification_requirement: { status: "required", action_url: "https://link.com/verify" } } });
    expect(await fl.cli.userInfo()).toEqual({ country: "CA", limits: { perTransaction: 50000, dailyRemaining: 380000, dailyLimit: 500000 }, verification: { status: "required", actionUrl: "https://link.com/verify" } });
  });

  it("creates a spend request with the exact flags, safe values and approval", async () => {
    fl = makeFakeLink();
    const sr = await create(fl);
    expect(sr).toMatchObject({ id: "lsrq_fake1", status: "pending_approval", approvalUrl: "https://link.com/approve/lsrq_fake1", amount: 4999 });
    const argv = fl.callsTo("spend-request", "create")[0] as string[];
    expect(argv).toEqual([
      "spend-request", "create",
      "--merchant-name", "Shop Inc Store",
      "--merchant-url", "https://shop.test",
      "--amount", "4999",
      "--currency", "usd",
      "--context", "x".repeat(120),
      "--total", "type:total,display_text:Total,amount:4999",
      "--idempotency-key", "idem1",
      "--request-approval",
      "--line-item", "name:Blue shoes size 9,unit_amount:2500,quantity:2",
      "--format", "json",
    ]);
  });

  it("creates testmode requests only when asked", async () => {
    fl = makeFakeLink({}, { test: true });
    await create(fl);
    expect(fl.callsTo("spend-request", "create")[0]).toContain("--test");
    fl.cleanup();
    fl = makeFakeLink();
    await create(fl);
    expect(fl.callsTo("spend-request", "create")[0]).not.toContain("--test");
  });

  it("surfaces link-cli errors with their code", async () => {
    fl = makeFakeLink({ createError: { code: "LIMIT_EXCEEDED", message: "Amount exceeds the per-request limit" } });
    await expect(create(fl)).rejects.toMatchObject({ linkCode: "LIMIT_EXCEEDED", message: "Amount exceeds the per-request limit" });
    fl.patch({ authenticated: false });
    await expect(fl.cli.retrieve("lsrq_fake1")).rejects.toMatchObject({ linkCode: "NOT_AUTHENTICATED" });
  });

  it("reads the status from the output, not the exit code, and passes polling flags", async () => {
    fl = makeFakeLink({ statuses: ["pending_approval", "approved"] });
    await create(fl);
    expect((await fl.cli.retrieve("lsrq_fake1", { intervalSec: 3, timeoutSec: 20 })).status).toBe("pending_approval");
    expect((await fl.cli.retrieve("lsrq_fake1")).status).toBe("approved");
    expect(fl.callsTo("spend-request", "retrieve")[0]).toEqual(["spend-request", "retrieve", "lsrq_fake1", "--interval", "3", "--max-attempts", "0", "--timeout", "20", "--format", "json"]);
  });

  it("marks a polling timeout retryable", async () => {
    fl = makeFakeLink({ pollTimeout: 1 });
    await create(fl);
    const err = await fl.cli.retrieve("lsrq_fake1", { intervalSec: 1, timeoutSec: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinkError);
    expect((err as LinkError).retryable).toBe(true);
  });

  it("writes the card to a 0600 file and keeps it out of stdout", async () => {
    fl = makeFakeLink({ statuses: ["approved"] });
    await create(fl);
    const file = `${fl.dir}/card.json`;
    const sr = await fl.cli.retrieveCardToFile("lsrq_fake1", file);
    expect(sr.status).toBe("approved");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(parseCard(JSON.parse(readFileSync(file, "utf8")))).toMatchObject({ number: FAKE_CARD.number, cvc: "737", expMonth: "7", expYear: "2030", name: "Alice Smith", line1: "1 Main St", postalCode: "90210" });
    expect(JSON.stringify(sr)).not.toContain(FAKE_CARD.number);
    expect(fl.callsTo("spend-request", "retrieve").at(-1)).toEqual(["spend-request", "retrieve", "lsrq_fake1", "--include", "card", "--output-file", file, "--format", "json"]);
  });

  it("cancels and reports", async () => {
    fl = makeFakeLink();
    await create(fl);
    await fl.cli.cancel("lsrq_fake1");
    expect(fl.state()["spendRequest"].status).toBe("canceled");
    await fl.cli.report({ domain: "shop.test", outcome: "blocked", spendRequestId: "lsrq_fake1", tags: ["captcha"] });
    expect(fl.callsTo("report")[0]).toEqual(["report", "--domain", "shop.test", "--outcome", "blocked", "--spend-request-id", "lsrq_fake1", "--tag", "captcha", "--format", "json"]);
  });

  it("explains output it cannot read", async () => {
    const run: LinkRunner = async () => ({ code: 0, stdout: "not json", stderr: "" });
    const cli = new LinkCli({ binary: "x", authFile: "/tmp/penny-none/auth.json", run });
    await expect(cli.userInfo()).rejects.toMatchObject({ linkCode: "BAD_OUTPUT" });
    const failing = new LinkCli({ binary: "x", authFile: "/tmp/penny-none/auth.json", run: async () => ({ code: 2, stdout: "", stderr: "boom\nmore" }) });
    await expect(failing.userInfo()).rejects.toMatchObject({ message: "link-cli failed with exit code 2: boom" });
  });

  it("does not create the auth file itself", async () => {
    fl = makeFakeLink({}, { session: false });
    expect(fl.cli.hasSession()).toBe(false);
    await fl.cli.userInfo();
    expect(existsSync(fl.authFile)).toBe(false);
  });
});

describe("helpers", () => {
  it("strips the separators link-cli uses in key:value flags", () => {
    expect(flagValue("a, b: c\nd")).toBe("a b c d");
  });

  it("reads a step-up from the request itself", () => {
    expect(nextActionOf({ id: "x", status: "requires_action", statusDetails: { requires_action: { next_action: { type: "verify", resolution: "manual", display_message: "Confirm it is you", action_url: "https://link.com/v" } } } })).toEqual({ type: "verify", resolution: "manual", message: "Confirm it is you", url: "https://link.com/v" });
    expect(nextActionOf({ id: "x", status: "approved" })).toBeUndefined();
  });

  it("accepts a card nested under a card key and rejects an incomplete one", () => {
    expect(parseCard({ card: { number: "4000 0099 9000 1984", cvc: "1", exp_month: 7, exp_year: 2030 } })).toMatchObject({ number: "4000009990001984", expMonth: "7" });
    expect(() => parseCard({ number: "4000009990001984" })).toThrow(/without a number, cvc or expiry/);
  });
});
