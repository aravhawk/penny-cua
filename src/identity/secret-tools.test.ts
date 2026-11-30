import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_TOTP_SEED, fake } from "../../tests/helpers/fake.js";
import { plantLegacyCard } from "../../tests/helpers/legacy-card.js";
import { makeTestContext, textOf, type TestContext } from "../../tests/helpers/identity.js";
import type { IdentityDeps } from "./deps.js";
import { createIdentityTools } from "./tools.js";

const PASSWORD = fake("password");
const SEED = FAKE_TOTP_SEED;

let t: TestContext;
afterEach(() => t?.cleanup());

async function setup(deps?: IdentityDeps): Promise<{ id: string }> {
  t = await makeTestContext({}, (ctx) => createIdentityTools(ctx, deps));
  t.driver.allowInputs("#user", "#pass", "#code", "#confirm");
  const login = await t.vault.add({ kind: "login", label: "GitHub", site: "github.com", fields: { username: "alice@example.com", password: PASSWORD, totp: SEED } });
  return { id: login.id };
}

describe("vault_search", () => {
  it("defaults to the current page's site and returns previews only", async () => {
    await setup();
    await t.vault.add({ kind: "login", label: "Other", site: "example.org", fields: { password: fake("other") } });
    const res = await t.run("vault_search", {});
    expect(textOf(res)).toContain("GitHub");
    expect(textOf(res)).toContain("username=a***@example.com");
    expect(textOf(res)).not.toContain("Other");
    expect(JSON.stringify(res)).not.toContain(PASSWORD);
    expect((res.structured?.["secrets"] as unknown[]).length).toBe(1);
  });

  it("matches subdomains of a saved site, honours query and kind, and explains empty results", async () => {
    await setup();
    expect(textOf(await t.run("vault_search", { site: "gist.github.com" }))).toContain("GitHub");
    expect(textOf(await t.run("vault_search", { query: "git" }))).toContain("GitHub");
    expect(textOf(await t.run("vault_search", { kind: "card" }))).toMatch(/Invalid arguments: kind/);
    t.driver.pageUrl = "https://nowhere.test/";
    expect(textOf(await t.run("vault_search", {}))).toMatch(/generate_secret.*ask_human/);
  });
});

describe("fill_secret", () => {
  it("fills the value through the driver and returns only a status", async () => {
    const { id } = await setup();
    const res = await t.run("fill_secret", { secret_id: id, field: "password", selector: "#pass" });
    expect(textOf(res)).toBe("filled password of GitHub");
    expect(res.isError).toBeUndefined();
    expect(t.driver.callsTo("fill")).toEqual([["#pass", PASSWORD]]);
    expect(t.redactor.redact(`saw ${PASSWORD}`)).toBe("saw [REDACTED]");
  });

  it("supports type mode and pressing Enter", async () => {
    const { id } = await setup();
    const res = await t.run("fill_secret", { secret_id: id, field: "username", selector: "#user", mode: "type", submit: true });
    expect(textOf(res)).toBe("filled username of GitHub and pressed Enter");
    expect(t.driver.callsTo("type")).toEqual([["#user", "alice@example.com"]]);
    expect(t.driver.callsTo("press")).toEqual([["Enter"]]);
  });

  it("refuses a look-alike page and never touches the browser", async () => {
    const { id } = await setup();
    t.driver.pageUrl = "https://github.com.evil.io/login";
    const res = await t.run("fill_secret", { secret_id: id, field: "password", selector: "#pass" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/belongs to github.com but the page is github.com.evil.io/);
    expect(t.driver.callsTo("fill")).toEqual([]);
    t.driver.pageUrl = "about:blank";
    expect(textOf(await t.run("fill_secret", { secret_id: id, field: "password", selector: "#pass" }))).toMatch(/Cannot tell which site/);
  });

  it("allows subdomains of the saved site and secrets without a site", async () => {
    const { id } = await setup();
    t.driver.pageUrl = "https://gist.github.com/x";
    expect((await t.run("fill_secret", { secret_id: id, field: "password", selector: "#pass" })).isError).toBeUndefined();
    const loose = await t.vault.add({ kind: "api_key", label: "Key", fields: { key: "sk-test-123456" } });
    t.driver.pageUrl = "https://anything.test/";
    t.driver.allowInputs("#k");
    expect((await t.run("fill_secret", { secret_id: loose.id, field: "key", selector: "#k" })).isError).toBeUndefined();
  });

  it("checks that the selector is a fillable input", async () => {
    const { id } = await setup();
    const call = (selector: string) => t.run("fill_secret", { secret_id: id, field: "password", selector });
    expect(textOf(await call("#missing"))).toMatch(/No element matches/);
    t.driver.elements.set("#box", { tag: "input", type: "checkbox" });
    expect(textOf(await call("#box"))).toMatch(/not a text input/);
    t.driver.elements.set("#btn", { tag: "button" });
    expect(textOf(await call("#btn"))).toMatch(/<button>/);
    t.driver.elements.set("#ro", { tag: "input", type: "text", disabled: true });
    expect(textOf(await call("#ro"))).toMatch(/disabled/);
    t.driver.elements.set("#area", { tag: "textarea" });
    expect((await call("#area")).isError).toBeUndefined();
    expect((await call("@e12")).isError).toBeUndefined();
    expect(t.driver.callsTo("fill").map((a) => a[0])).toEqual(["#area", "@e12"]);
  });

  it("refuses unknown ids and fields, cards, and plain TOTP seeds", async () => {
    const { id } = await setup();
    expect(textOf(await t.run("fill_secret", { secret_id: "sec_nope", field: "password", selector: "#pass" }))).toMatch(/No secret with id/);
    expect(textOf(await t.run("fill_secret", { secret_id: id, field: "cvc", selector: "#pass" }))).toMatch(/no field "cvc".*username, password, totp/);
    expect(textOf(await t.run("fill_secret", { secret_id: id, field: "totp", selector: "#pass" }))).toMatch(/use fill_totp|Use fill_totp/);
    const card = await plantLegacyCard(t.vault, { number: "4242424242424242", cvc: "123" });
    expect(textOf(await t.run("fill_secret", { secret_id: card, field: "number", selector: "#pass" }))).toMatch(/request_payment/);
    expect(textOf(await t.run("vault_search", { query: "Visa" }))).toMatch(/No saved secrets/);
    expect(t.driver.callsTo("fill")).toEqual([]);
  });

  it("validates arguments and scrubs secrets that driver errors echo", async () => {
    const { id } = await setup();
    expect(textOf(await t.run("fill_secret", { secret_id: id }))).toMatch(/Invalid arguments: field/);
    t.driver.fillError = new Error(`agent-browser failed to type "${PASSWORD}"`);
    const res = await t.run("fill_secret", { secret_id: id, field: "password", selector: "#pass" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("[REDACTED]");
    expect(textOf(res)).not.toContain(PASSWORD);
    expect(t.logs.join()).not.toContain(PASSWORD);
  });
});

describe("fill_totp", () => {
  it("fills the current code", async () => {
    const { id } = await setup();
    const spy = vi.spyOn(t.vault, "totp").mockResolvedValue({ code: "482913", expiresInSec: 17 });
    const res = await t.run("fill_totp", { secret_id: id, selector: "#code", submit: true });
    expect(textOf(res)).toBe("filled one-time code for GitHub (valid about 17s) and pressed Enter");
    expect(t.driver.callsTo("fill")).toEqual([["#code", "482913"]]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("waits for the next window when fewer than 3 seconds remain", async () => {
    const slept: number[] = [];
    const { id } = await setup({ sleep: async (ms) => void slept.push(ms) });
    vi.spyOn(t.vault, "totp").mockResolvedValueOnce({ code: "111111", expiresInSec: 2 }).mockResolvedValueOnce({ code: "222222", expiresInSec: 30 });
    await t.run("fill_totp", { secret_id: id, selector: "#code" });
    expect(slept).toEqual([3000]);
    expect(t.driver.callsTo("fill")).toEqual([["#code", "222222"]]);
  });

  it("real codes: totp secrets and logins both work; missing seed points to email/human", async () => {
    const { id } = await setup();
    const seed = await t.vault.add({ kind: "totp", label: "Seed", fields: { seed: SEED } });
    t.driver.pageUrl = "https://anywhere.test";
    await t.run("fill_totp", { secret_id: seed.id, selector: "#code" });
    expect(t.driver.callsTo("fill")[0]?.[1]).toMatch(/^\d{6}$/);
    const plain = await t.vault.add({ kind: "login", label: "NoTotp", fields: { password: fake("plain") } });
    expect(textOf(await t.run("fill_totp", { secret_id: plain.id, selector: "#code" }))).toMatch(/get_email_code.*ask_human/);
    t.driver.pageUrl = "https://evil.test";
    expect(textOf(await t.run("fill_totp", { secret_id: id, selector: "#code" }))).toMatch(/belongs to github.com/);
  });
});

describe("generate_secret and save_login", () => {
  it("saves the password BEFORE filling, fills both fields and returns only the id", async () => {
    await setup();
    t.driver.pageUrl = "https://signup.acme.test/new";
    let savedBeforeFill: number | undefined;
    const originalFill = t.driver.fill.bind(t.driver);
    t.driver.fill = async (s, v) => {
      savedBeforeFill ??= (await t.vault.list({ query: "Acme" })).length;
      return originalFill(s, v);
    };
    const res = await t.run("generate_secret", { label: "Acme account", username: "me@example.com", length: 20, selector: "#pass", confirm_selector: "#confirm" });
    expect(savedBeforeFill).toBe(1);
    const id = res.structured?.["secret_id"] as string;
    expect(textOf(res)).toContain(id);
    expect(textOf(res)).toMatch(/Saved new login .*Password typed into both fields/);
    const stored = await t.vault.getField(id, "password");
    expect(stored).toHaveLength(20);
    expect(t.driver.callsTo("fill")).toEqual([["#pass", stored], ["#confirm", stored]]);
    expect(textOf(res)).not.toContain(stored);
    expect((await t.vault.preview(id))?.site).toBe("signup.acme.test");
    expect(t.redactor.redact(stored)).toBe("[REDACTED]");
  });

  it("keeps the saved login when filling fails and says so", async () => {
    await setup();
    t.driver.pageUrl = "https://acme.test/";
    const res = await t.run("generate_secret", { label: "Acme", site: "acme.test", selector: "#nope" });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toMatch(/Saved new login.*Filling failed.*fill_secret.*save_login/s);
    expect(await t.vault.list({ query: "Acme" })).toHaveLength(1);
  });

  it("honours symbols=false and works without a selector", async () => {
    await setup();
    const res = await t.run("generate_secret", { label: "Plain", site: "plain.test", symbols: false });
    expect(await t.vault.getField(res.structured?.["secret_id"] as string, "password")).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(t.driver.callsTo("fill")).toEqual([]);
  });

  it("save_login updates username, site and label of logins only", async () => {
    const { id } = await setup();
    const res = await t.run("save_login", { secret_id: id, username: "alice2", label: "GitHub main" });
    expect(textOf(res)).toContain("GitHub main");
    expect(await t.vault.getField(id, "username")).toBe("alice2");
    expect(textOf(await t.run("save_login", { secret_id: id }))).toMatch(/Nothing to update/);
    const note = await t.vault.add({ kind: "note", label: "N", fields: { text: "just a note" } });
    expect(textOf(await t.run("save_login", { secret_id: note.id, username: "x" }))).toMatch(/only edits logins/);
  });
});

describe("sign_in", () => {
  it("fills username and password, then clicks submit", async () => {
    await setup();
    const res = await t.run("sign_in", { site: "github.com", username_selector: "#user", password_selector: "#pass", submit_selector: "#go" });
    expect(textOf(res)).toBe("signed in with GitHub: filled username, password, clicked submit. If a code is requested next, use fill_totp.");
    expect(t.driver.callsTo("fill")).toEqual([["#user", "alice@example.com"], ["#pass", PASSWORD]]);
    expect(t.driver.callsTo("click")).toEqual([["#go"]]);
  });

  it("includes the 2FA code when a selector is given", async () => {
    await setup();
    vi.spyOn(t.vault, "totp").mockResolvedValue({ code: "654321", expiresInSec: 20 });
    const res = await t.run("sign_in", { site: "github.com", username_selector: "#user", password_selector: "#pass", totp_selector: "#code" });
    expect(textOf(res)).toContain("one-time code");
    expect(t.driver.callsTo("fill")[2]).toEqual(["#code", "654321"]);
  });

  it("asks which login to use when several match, and prefers an exact site match", async () => {
    await setup();
    const second = await t.vault.add({ kind: "login", label: "GitHub work", site: "github.com", fields: { username: "w", password: "work-password-1" } });
    const ambiguous = await t.run("sign_in", { site: "github.com", username_selector: "#user", password_selector: "#pass" });
    expect(ambiguous.isError).toBe(true);
    expect(textOf(ambiguous)).toMatch(/secret_id/);
    expect(textOf(ambiguous)).toContain(second.id);
    expect(t.driver.callsTo("fill")).toEqual([]);
    const picked = await t.run("sign_in", { site: "github.com", username_selector: "#user", password_selector: "#pass", secret_id: second.id });
    expect(textOf(picked)).toContain("GitHub work");
    await t.vault.add({ kind: "login", label: "Gist", site: "gist.github.com", fields: { password: "gist-password-1" } });
    t.driver.pageUrl = "https://gist.github.com/";
    const exact = await t.run("sign_in", { site: "gist.github.com", username_selector: "#user", password_selector: "#pass" });
    expect(textOf(exact)).toContain("Gist");
  });

  it("explains a missing login and refuses on the wrong page", async () => {
    const { id } = await setup();
    expect(textOf(await t.run("sign_in", { site: "unknown.test", username_selector: "#user", password_selector: "#pass" }))).toMatch(/No saved login.*generate_secret/);
    t.driver.pageUrl = "https://github.evil.test/";
    expect(textOf(await t.run("sign_in", { site: "github.com", username_selector: "#user", password_selector: "#pass", secret_id: id }))).toMatch(/Not filled/);
    expect(t.driver.callsTo("fill")).toEqual([]);
  });
});
