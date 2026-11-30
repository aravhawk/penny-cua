import { z } from "zod";
import type { RunnerContext, SecretPreview, ToolDefinition } from "../types.js";
import { currentHost, requireFillable, requireSiteMatch } from "./page.js";
import { ToolFailure, defineTool, errorResult, textResult } from "./tool.js";
import { resolveDeps, type IdentityDeps } from "./deps.js";
import { normalizeSite } from "../vault/site.js";

/** Windows shorter than this are skipped: the code could expire between reading and submitting. */
const MIN_TOTP_SECONDS = 3;

const NEVER_FILL_PLAIN = new Set(["totp", "seed"]);

function line(p: SecretPreview): string {
  const hints = Object.entries(p.hints)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `${p.id} | ${p.kind} | "${p.label}" | site=${p.site ?? "-"} | fields: ${p.fields.join(",")}${hints ? " | " + hints : ""}`;
}

/** Secret-handling tools: search, fill, TOTP, create, sign in. None of them ever returns a secret value. */
export function createSecretTools(ctx: RunnerContext, rawDeps?: IdentityDeps): ToolDefinition[] {
  const deps = resolveDeps(rawDeps);
  const { vault, browser, redactor } = ctx;

  const redactionsReady = vault.registerRedactions(redactor).catch((err: unknown) => {
    ctx.log("warn", `Could not register vault values with the redactor: ${err instanceof Error ? err.message : String(err)}`);
  });

  async function load(secretId: string): Promise<SecretPreview> {
    await redactionsReady;
    const preview = await vault.preview(secretId);
    if (!preview) throw new ToolFailure(`No secret with id ${secretId}. Use vault_search to find ids.`);
    return preview;
  }

  async function put(selector: string, value: string, mode: "fill" | "type"): Promise<void> {
    redactor.add(value);
    await requireFillable(browser, selector);
    if (mode === "type") await browser.type(selector, value);
    else await browser.fill(selector, value);
  }

  async function fillField(preview: SecretPreview, field: string, selector: string, mode: "fill" | "type"): Promise<void> {
    if (!preview.fields.includes(field)) {
      throw new ToolFailure(`"${preview.label}" has no field "${field}". Its fields: ${preview.fields.join(", ")}.`);
    }
    await requireSiteMatch(browser, preview.site);
    await put(selector, await vault.getField(preview.id, field), mode);
  }

  async function freshTotp(id: string, field: string | undefined): Promise<{ code: string; expiresInSec: number }> {
    let result = await vault.totp(id, field);
    if (result.expiresInSec < MIN_TOTP_SECONDS) {
      await deps.sleep((result.expiresInSec + 1) * 1000);
      result = await vault.totp(id, field);
    }
    return result;
  }

  const vaultSearch = defineTool(ctx, {
    name: "vault_search",
    description:
      "Find saved logins/keys. Returns ids, labels and masked hints only, never secret values. Omit site and query to search the current page's site.",
    input: {
      site: z.string().optional().describe("Hostname or URL, e.g. github.com. Matches parent domains."),
      query: z.string().optional().describe("Text to match in label, site or tags."),
      kind: z.enum(["login", "totp", "api_key", "note", "generic"]).optional(),
    },
    async run({ site, query, kind }) {
      await redactionsReady;
      const target = site ?? (query ? undefined : await currentHost(browser));
      const found = (await vault.list({ ...(target ? { site: target } : {}), ...(query ? { query } : {}), ...(kind ? { kind } : {}) })).filter((p) => p.kind !== "card");
      if (found.length === 0) {
        return textResult(`No saved secrets match${target ? " " + target : ""}. If you need an account here, create one and use generate_secret first; for a code only a person can read, use ask_human.`, { secrets: [] });
      }
      return textResult(found.map(line).join("\n"), { secrets: found });
    },
  });

  const fillSecret = defineTool(ctx, {
    name: "fill_secret",
    description:
      "Type a saved secret field (e.g. username, password) into a page input. You never see the value. Refuses if the page is not the secret's site.",
    input: {
      secret_id: z.string(),
      field: z.string().describe("Field name from vault_search, e.g. username or password."),
      selector: z.string().describe("@ref from your latest snapshot or a CSS selector of the input."),
      submit: z.boolean().optional().describe("Press Enter after filling."),
      mode: z.enum(["fill", "type"]).optional().describe("Use type for inputs that need real key events."),
    },
    async run({ secret_id, field, selector, submit, mode }) {
      const preview = await load(secret_id);
      if (preview.kind === "card") throw new ToolFailure("penny-cua does not store cards. At checkout call request_payment; the daemon pays with a one-time Link card.");
      if (NEVER_FILL_PLAIN.has(field)) throw new ToolFailure("One-time-code seeds are never typed into pages. Use fill_totp.");
      await fillField(preview, field, selector, mode ?? "fill");
      if (submit) await browser.press("Enter");
      return textResult(`filled ${field} of ${preview.label}${submit ? " and pressed Enter" : ""}`);
    },
  });

  const fillTotp = defineTool(ctx, {
    name: "fill_totp",
    description: "Type the current one-time code (2FA) of a saved login or totp secret into an input. Waits for a fresh code if the current one is about to expire.",
    input: {
      secret_id: z.string(),
      selector: z.string(),
      field: z.string().optional().describe("Seed field; defaults to totp (login) or seed (totp secret)."),
      submit: z.boolean().optional().describe("Press Enter after filling."),
    },
    async run({ secret_id, selector, field, submit }) {
      const preview = await load(secret_id);
      const seedField = field ?? (preview.kind === "totp" ? "seed" : "totp");
      if (!preview.fields.includes(seedField)) {
        throw new ToolFailure(`"${preview.label}" has no authenticator seed. Try get_email_code, otherwise ask_human with kind=code.`);
      }
      await requireSiteMatch(browser, preview.site);
      const { code, expiresInSec } = await freshTotp(secret_id, field);
      await requireFillable(browser, selector);
      await browser.fill(selector, code);
      if (submit) await browser.press("Enter");
      return textResult(`filled one-time code for ${preview.label} (valid about ${expiresInSec}s)${submit ? " and pressed Enter" : ""}`);
    },
  });

  const generateSecret = defineTool(ctx, {
    name: "generate_secret",
    description:
      "Create a strong password, SAVE it to the vault immediately, and optionally type it into the password field(s). Use this FIRST when signing up for an account. Returns only the new secret id.",
    input: {
      label: z.string().describe("Name for the saved login, e.g. 'Acme account'."),
      site: z.string().optional().describe("Hostname; defaults to the current page's site."),
      username: z.string().optional().describe("Account username or email to store with it."),
      length: z.number().int().min(8).max(128).optional(),
      symbols: z.boolean().optional().describe("Include symbols (default true). Set false if the site rejects them."),
      selector: z.string().optional().describe("Password input to fill."),
      confirm_selector: z.string().optional().describe("Confirm-password input to fill with the same value."),
    },
    async run({ label, site, username, length, symbols, selector, confirm_selector }) {
      await redactionsReady;
      const host = site ? normalizeSite(site) : await currentHost(browser);
      const password = vault.generate({ ...(length === undefined ? {} : { length }), ...(symbols === undefined ? {} : { symbols }) });
      redactor.add(password);
      const saved = await vault.add({ kind: "login", label, ...(host ? { site: host } : {}), fields: { password, ...(username ? { username } : {}) } });
      const notes = [`Saved new login ${saved.id} ("${label}") in the vault.`];
      try {
        for (const target of [selector, confirm_selector]) {
          if (!target) continue;
          await requireSiteMatch(browser, saved.site);
          await put(target, password, "fill");
        }
        if (selector) notes.push(confirm_selector ? "Password typed into both fields." : "Password typed into the field.");
      } catch (err) {
        notes.push(`Filling failed (${err instanceof Error ? err.message : String(err)}). The login is saved; use fill_secret with this id.`);
      }
      if (!username) notes.push("Record the username with save_login once you chose it.");
      return textResult(notes.join(" "), { secret_id: saved.id });
    },
  });

  const saveLogin = defineTool(ctx, {
    name: "save_login",
    description: "Update a saved login's username, site or label (for example after account creation settled on a username).",
    input: {
      secret_id: z.string(),
      username: z.string().optional(),
      site: z.string().optional(),
      label: z.string().optional(),
    },
    async run({ secret_id, username, site, label }) {
      const preview = await load(secret_id);
      if (preview.kind !== "login") throw new ToolFailure("save_login only edits logins.");
      if (!username && !site && !label) throw new ToolFailure("Nothing to update: pass username, site or label.");
      const updated = await vault.update(secret_id, {
        ...(username ? { fields: { username } } : {}),
        ...(site ? { site } : {}),
        ...(label ? { label } : {}),
      });
      return textResult(`Updated ${updated.id} ("${updated.label}", site ${updated.site ?? "-"}).`, { secret_id: updated.id });
    },
  });

  const signIn = defineTool(ctx, {
    name: "sign_in",
    description:
      "Fill a saved login into the username and password inputs of the current page (plus the 2FA code if totp_selector is given) and optionally click submit. Picks the vault login for the site automatically.",
    input: {
      site: z.string().describe("Hostname of the site, e.g. github.com."),
      username_selector: z.string(),
      password_selector: z.string(),
      submit_selector: z.string().optional(),
      secret_id: z.string().optional().describe("Pick a specific login when several match."),
      totp_selector: z.string().optional().describe("Fill the authenticator code here too, when the login has one and the field is on this page."),
    },
    async run({ site, username_selector, password_selector, submit_selector, secret_id, totp_selector }) {
      await redactionsReady;
      let preview: SecretPreview;
      if (secret_id) {
        preview = await load(secret_id);
      } else {
        const logins = (await vault.list({ kind: "login", site })).filter((p) => p.fields.includes("password"));
        const exact = logins.filter((p) => p.site && normalizeSite(p.site) === normalizeSite(site));
        const choices = exact.length > 0 ? exact : logins;
        if (choices.length === 0) {
          return errorResult(`No saved login for ${site}. Create the account with generate_secret, or ask_human if you need credentials only a person has.`);
        }
        if (choices.length > 1) {
          return errorResult(`Several logins match ${site}; call sign_in again with secret_id:\n${choices.map(line).join("\n")}`);
        }
        preview = choices[0] as SecretPreview;
      }
      if (preview.kind !== "login") throw new ToolFailure("That secret is not a login.");
      await requireSiteMatch(browser, preview.site ?? site);
      const filled: string[] = [];
      if (preview.fields.includes("username")) {
        await put(username_selector, await vault.getField(preview.id, "username"), "fill");
        filled.push("username");
      }
      await put(password_selector, await vault.getField(preview.id, "password"), "fill");
      filled.push("password");
      if (totp_selector && preview.fields.includes("totp")) {
        const { code } = await freshTotp(preview.id, "totp");
        await requireFillable(browser, totp_selector);
        await browser.fill(totp_selector, code);
        filled.push("one-time code");
      }
      if (submit_selector) await browser.click(submit_selector);
      const next = preview.fields.includes("totp") && !totp_selector ? " If a code is requested next, use fill_totp." : "";
      return textResult(`signed in with ${preview.label}: filled ${filled.join(", ")}${submit_selector ? ", clicked submit" : ""}.${next}`);
    },
  });

  return [vaultSearch, fillSecret, fillTotp, generateSecret, saveLogin, signIn];
}
