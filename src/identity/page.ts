import { z } from "zod";
import type { BrowserDriver } from "../types.js";
import { hostCovers, normalizeSite } from "../vault/site.js";
import { ToolFailure } from "./tool.js";

/** Hostname of the page the task's browser is on, or undefined (about:blank, file:, driver error). */
export async function currentHost(driver: BrowserDriver): Promise<string | undefined> {
  try {
    const url = new URL(await driver.url());
    return url.hostname ? normalizeSite(url.hostname) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Phishing guard: a secret saved for a site is only typed into a page of that site (or a subdomain).
 * Secrets without a site are allowed anywhere. Returns the page host.
 */
export async function requireSiteMatch(driver: BrowserDriver, site: string | undefined): Promise<string | undefined> {
  const host = await currentHost(driver);
  if (!site) return host;
  if (!host) throw new ToolFailure("Cannot tell which site the page is on, so the secret was not filled. Open the site's page first.");
  if (!hostCovers(site, host)) {
    throw new ToolFailure(`This secret belongs to ${site} but the page is ${host}. Not filled. Check the address; this may be a look-alike site.`);
  }
  return host;
}

const INPUT_TYPES_REFUSED = new Set(["hidden", "checkbox", "radio", "button", "submit", "reset", "image", "file", "range", "color"]);

const inspectResult = z.object({
  found: z.boolean(),
  tag: z.string().optional(),
  type: z.string().optional(),
  editable: z.boolean().optional(),
  disabled: z.boolean().optional(),
});

/** Script that describes the element a CSS selector points at (exported for tests). */
function inspectScript(selector: string): string {
  return `(() => {
  let el;
  try { el = document.querySelector(${JSON.stringify(selector)}); } catch (e) { return { found: false }; }
  if (!el) return { found: false };
  return { found: true, tag: el.tagName.toLowerCase(), type: (el.getAttribute("type") || "").toLowerCase(), editable: el.isContentEditable === true, disabled: el.disabled === true || el.readOnly === true };
})()`;
}

/**
 * Verifies a CSS selector points at a fillable text field before a secret is sent to it.
 * @refs from the agent's snapshot cannot be resolved with querySelector, so they pass unverified
 * and the driver's own fill reports a missing element.
 */
export async function requireFillable(driver: BrowserDriver, selector: string): Promise<void> {
  if (selector.startsWith("@")) return;
  const raw = await driver.evalJs(inspectScript(selector));
  const parsed = inspectResult.safeParse(raw);
  if (!parsed.success) return;
  const el = parsed.data;
  if (!el.found) throw new ToolFailure(`No element matches "${selector}". Take a fresh snapshot and use a current selector or @ref.`);
  if (el.disabled) throw new ToolFailure(`"${selector}" is disabled or read-only.`);
  const fillable = el.editable || el.tag === "textarea" || (el.tag === "input" && !INPUT_TYPES_REFUSED.has(el.type ?? ""));
  if (!fillable) throw new ToolFailure(`"${selector}" is a <${el.tag}${el.type ? " type=" + el.type : ""}>, not a text input. Pick the input field.`);
}
