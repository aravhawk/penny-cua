import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BrowserDriver } from "../types.js";
import { PennyError } from "../util/errors.js";
import { pageUrl, type UpstreamCall } from "./batch.js";

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function rawEntries(raw: readonly string[] | undefined): string[] {
  return (raw ?? []).map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
}

/** One allowedDomains entry ("Example.com", "*.example.com", "https://example.com/x") as a bare lowercase host, or undefined when it names no host. */
function normalizeEntry(entry: string): string | undefined {
  let host = entry.toLowerCase();
  if (host.includes("://")) {
    try {
      host = new URL(host).hostname;
    } catch {
      return undefined;
    }
  }
  host = host.replace(/^\*\./, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  return HOSTNAME.test(host) ? host : undefined;
}

/** Normalize a task's allowedDomains to bare lowercase hosts. Entries that name no host are dropped; see {@link allowedDomainsError}. */
export function parseAllowedDomains(raw: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of rawEntries(raw)) {
    const host = normalizeEntry(entry);
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** Why an allowedDomains list is unusable (an entry that names no host), or undefined when every entry is a host. */
export function allowedDomainsError(raw: readonly string[] | undefined): string | undefined {
  const bad = rawEntries(raw).filter((entry) => !normalizeEntry(entry));
  if (Array.isArray(raw) && raw.some((entry) => typeof entry !== "string" || !entry.trim())) return "allowedDomains entries must be non-empty host names";
  return bad.length > 0 ? `allowedDomains entries must be host names such as example.com; not a host: ${bad.slice(0, 3).map((b) => JSON.stringify(b.slice(0, 80))).join(", ")}` : undefined;
}

/**
 * The allowlist as it travels from the daemon to the browser proxy (env PENNY_ALLOWED_DOMAINS): the validated,
 * normalized hosts as a JSON array, so nothing in a raw entry (a comma inside a URL, say) can add a host on the
 * way. Unset when the task has no allowlist.
 */
export function allowedDomainsToEnv(raw: readonly string[] | undefined): string {
  return raw?.length ? JSON.stringify(parseAllowedDomains(raw)) : "";
}

/** Read {@link allowedDomainsToEnv}'s value: undefined for no allowlist; anything unreadable allows no site. */
export function allowedDomainsFromEnv(value: string | undefined): string[] | undefined {
  // Only an absent or empty value means no allowlist (what allowedDomainsToEnv writes for none); anything else that
  // is not a JSON list of hosts, whitespace included, allows no site.
  if (value === undefined || value === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((h): h is string => typeof h === "string")) return parsed;
  } catch {
    // fall through: fail closed
  }
  return [];
}

/**
 * A task's allowlist as daemon-side checks apply it: undefined (no list, or an empty one) allows every site; a
 * list that names hosts allows those; a list that names none (only entries that are not hosts, as a task loaded
 * from disk may carry) allows no site at all, never every site.
 */
export function domainPolicy(raw: readonly string[] | undefined): string[] | undefined {
  return raw?.length ? parseAllowedDomains(raw) : undefined;
}

/** Whether `url` may be shown under `policy` (see {@link domainPolicy}). A deny-all policy allows only neutral pages. */
export function policyAllows(url: string, policy: readonly string[] | undefined): boolean {
  if (policy === undefined) return true;
  if (policy.length === 0) return NEUTRAL.test(url.trim());
  return isUrlAllowed(url, policy);
}

/** Pages a browser shows on its own (blank tab, error pages); never a site the agent could work on. */
const NEUTRAL = /^(about:|chrome-error:|data:,?$)/i;
/** "host:port/path" with no scheme: `new URL` would read "host:" as a scheme. */
const HOST_PORT = /^[^/:?#\s]+:\d+(?:[/?#]|$)/;

/**
 * True when `url` may be visited under `domains`: an http(s) page whose host is a listed domain or a subdomain
 * of one, or a neutral browser page. Everything else (other hosts, file:, javascript:, chrome:, an empty or
 * unknown address) is refused. An empty list allows everything.
 */
export function isUrlAllowed(url: string, domains: readonly string[]): boolean {
  if (domains.length === 0) return true;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (NEUTRAL.test(trimmed)) return true;
  let parsed: URL;
  try {
    parsed = new URL(HOST_PORT.test(trimmed) ? `https://${trimmed}` : trimmed);
  } catch {
    // A bare host ("example.com/path") is how agents often pass URLs to open.
    try {
      parsed = new URL(`https://${trimmed}`);
    } catch {
      return false;
    }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Tools that take a URL to load, and the argument it is in. */
const URL_ARGS: Record<string, string> = {
  agent_browser_open: "url",
  agent_browser_navigate: "url",
  agent_browser_tab_new: "url",
  agent_browser_read: "url",
};
const READ = "agent_browser_read";
const TAB_LIST = "agent_browser_tab_list";
const GET_URL = "agent_browser_get_url";
const GET_TITLE = "agent_browser_get_title";
const SCREENSHOT = "agent_browser_screenshot";
/** Tools that move the browser or manage tabs without acting on the current page's content. */
const NAVIGATION = new Set(["agent_browser_open", "agent_browser_navigate", "agent_browser_tab_new", "agent_browser_back", "agent_browser_forward", "agent_browser_reload", "agent_browser_tab_switch", "agent_browser_tab_close", "agent_browser_tab_list", "agent_browser_close", "agent_browser_wait_ms"]);

const blocked = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/** The page `read` actually fetched, after redirects (agent-browser reports it as finalUrl). */
function readFinalUrl(result: CallToolResult): string | undefined {
  // Only finalUrl says where the text came from; `url` is just what was asked for, before any redirect.
  const url = (result.structuredContent as { response?: { data?: { finalUrl?: unknown } } } | undefined)?.response?.data?.finalUrl;
  return typeof url === "string" && url.trim() ? url : undefined;
}

/** The `{ url, title }` an eval of the current page returned, or undefined when it cannot be read. */
function parseObservation(result: CallToolResult | undefined): { url: string; title: string } | undefined {
  if (!result || result.isError) return undefined;
  const raw = (result.structuredContent as { response?: { data?: { result?: unknown } } } | undefined)?.response?.data?.result ?? result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  let value: unknown = raw;
  try {
    if (typeof value === "string") value = JSON.parse(value);
    if (typeof value === "string") value = JSON.parse(value);
  } catch {
    return undefined;
  }
  const seen = value as { url?: unknown; title?: unknown } | null;
  return seen && typeof seen.url === "string" && typeof seen.title === "string" ? { url: seen.url, title: seen.title } : undefined;
}

/** Scheme and host of `url`, never its path, query or fragment (they can carry tokens), for refusal messages. */
function describeTarget(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "a page whose address could not be read";
  for (const candidate of [HOST_PORT.test(trimmed) ? `https://${trimmed}` : trimmed, `https://${trimmed}`]) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return `${parsed.protocol}//${parsed.host}`;
      return `a ${parsed.protocol} address`;
    } catch {
      continue;
    }
  }
  return "an address outside the list";
}

/**
 * Enforces a task's allowedDomains inside the browser proxy, in front of agent-browser. A tool call that would
 * load a disallowed URL is refused before it runs; `read` of the current tab is refused while the tab is on a
 * disallowed (or unknown) page, and a `read` that was redirected off the list is withheld; after any other call
 * the current page is checked, and if it ended up on a disallowed site (a link, a redirect, script navigation)
 * the browser is sent back and the call's output is withheld, so the agent never reads that page.
 *
 * This is navigation-level: it governs the page the browser shows, not every request that page makes.
 */
export class NavigationGuard {
  private readonly domains: readonly string[];
  /** True when the task set an allowlist, even one with no usable host (which then allows no site at all). */
  readonly active: boolean;

  /** `policy`: the task's allowlist, or undefined for none. A list (even an empty one) is enforced. */
  constructor(policy: readonly string[] | undefined, private readonly call: UpstreamCall) {
    this.domains = parseAllowedDomains(policy);
    this.active = policy !== undefined;
  }

  allows(url: string): boolean {
    if (!this.active) return true;
    if (this.domains.length === 0) return NEUTRAL.test(url.trim());
    return isUrlAllowed(url, this.domains);
  }

  private refusal(url: string): string {
    return `penny-cua blocked ${describeTarget(url)}: this task may only visit ${this.domains.join(", ") || "no site (its allowedDomains has no valid host)"}. Stay on those sites.`;
  }

  /** Refusal for a call that would load a disallowed URL, checked from its arguments alone (a batch is checked whole, before any step runs). */
  check(name: string, args: Record<string, unknown>): CallToolResult | undefined {
    if (!this.active) return undefined;
    const key = URL_ARGS[name];
    const target = key ? args[key] : undefined;
    if (typeof target === "string" && target.trim() && !this.allows(target)) return blocked(this.refusal(target));
    if (name === "agent_browser_batch") {
      const actions = Array.isArray(args["actions"]) ? (args["actions"] as unknown[]) : [];
      for (const action of actions) {
        const step = typeof action === "object" && action !== null ? (action as Record<string, unknown>) : {};
        if (step["do"] === "open" && typeof step["value"] === "string" && !this.allows(step["value"])) return blocked(`Nothing ran: ${this.refusal(step["value"])}`);
      }
    }
    return undefined;
  }

  /** Run one upstream call under the guard: refuse disallowed targets up front, and pull the browser back off a disallowed page afterwards. */
  async run(name: string, args: Record<string, unknown>, upstream: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const refused = this.check(name, args);
    if (refused || !this.active) return refused ?? upstream();
    if (name === READ) return this.read(args, upstream);
    if (name === GET_URL) return this.url(upstream);
    if (name === GET_TITLE) return this.title();
    if (name === SCREENSHOT) return this.capture(upstream);
    // A page can move off the list between calls (a redirect, a timer): check before acting on it, so a fill or
    // click never reaches a page outside the list. Navigation tools only leave the page and are checked after.
    if (!NAVIGATION.has(name)) {
      const before = await pageUrl(this.call);
      if (!this.allows(before)) {
        const escaped = await this.enforce();
        return blocked(`${escaped ?? this.refusal(before)} Nothing was done on that page.`);
      }
    }
    const result = await upstream();
    const escaped = await this.enforce();
    if (escaped) return blocked(escaped);
    return name === TAB_LIST ? this.filterTabs(result) : result;
  }

  /**
   * A screenshot needs an http(s) page on the list before and after the capture: an about:blank, about:srcdoc,
   * data: or error page can show content from an origin its address does not reveal, so under an allowlist it is
   * never captured, though navigation may still pass through about:blank (see {@link capturable}).
   */
  private async capture(upstream: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const before = await pageUrl(this.call);
    if (!this.capturable(before)) return this.withholdCapture(before);
    const result = await upstream();
    const after = await pageUrl(this.call);
    if (!this.capturable(after)) return this.withholdCapture(after);
    return result;
  }

  private capturable(url: string): boolean {
    return /^https?:\/\//i.test(url.trim()) && this.allows(url);
  }

  private async withholdCapture(url: string): Promise<CallToolResult> {
    if (!this.allows(url)) await this.enforce();
    return blocked(`penny-cua withheld the screenshot: ${describeTarget(url)} is not an http(s) page this task may visit (${this.domains.join(", ") || "no site"}). Open an allowed page first.`);
  }

  /** get_url is judged by the address it returned, not by a later look that a redirect could have changed. */
  private async url(upstream: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const result = await upstream();
    if (result.isError) return result;
    const url = result.content.map((part) => (part.type === "text" ? part.text : "")).join("").trim();
    if (this.allows(url)) return result;
    await this.enforce();
    return blocked(`${this.refusal(url)} The page's address was withheld.`);
  }

  /**
   * get_title reads the title and the address in one look at the page, so the title is never judged by another
   * page's address. The script returns a plain object, which the browser serializes: a page that replaces
   * JSON.stringify cannot make up the address it reports.
   */
  private async title(): Promise<CallToolResult> {
    const seen = parseObservation(await this.call("agent_browser_eval", { script: "({ url: location.href, title: document.title })" }).catch(() => undefined));
    if (!seen) return blocked("penny-cua withheld the page title: it could not check the page against this task's allowedDomains.");
    if (this.allows(seen.url)) return { content: [{ type: "text", text: seen.title }] };
    await this.enforce();
    return blocked(`${this.refusal(seen.url)} The page's title was withheld.`);
  }

  /**
   * tab_list names every tab, including background tabs on sites outside the list (one left by an earlier
   * task, say): their address and title are replaced with a note. A list the guard cannot read is withheld.
   */
  private filterTabs(result: CallToolResult): CallToolResult {
    if (result.isError) return result;
    const response = (result.structuredContent as { response?: { data?: { tabs?: unknown } } } | undefined)?.response;
    const tabs = response?.data?.tabs;
    if (!Array.isArray(tabs)) return blocked("penny-cua withheld the tab list: it could not check the tabs against this task's allowedDomains.");
    const shown = tabs.map((tab: unknown) => {
      const t = typeof tab === "object" && tab !== null ? (tab as Record<string, unknown>) : {};
      if (typeof t["url"] === "string" && this.allows(t["url"])) return t;
      return { tabId: t["tabId"], active: t["active"], hidden: "outside this task's allowedDomains" };
    });
    const data = { tabs: shown };
    return { content: [{ type: "text", text: JSON.stringify({ data, error: null, success: true }, null, 2) }], structuredContent: { response: { data, error: null, success: true } } };
  }

  /** `read` fetches without moving the browser: check the tab it reads (no url) and the page it ended on. */
  private async read(args: Record<string, unknown>, upstream: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const target = typeof args["url"] === "string" && args["url"].trim() ? args["url"] : undefined;
    if (!target) {
      const current = await pageUrl(this.call);
      if (!this.allows(current)) return blocked(`${this.refusal(current)} The current tab was not read.`);
    }
    const result = await upstream();
    if (result.isError) return result;
    const final = readFinalUrl(result);
    if (final === undefined || !this.allows(final)) return blocked(`${this.refusal(final ?? "")} The page's text was withheld.`);
    return result;
  }

  /** If the current page is outside the allowed domains (or its address cannot be read), go back (or to a blank page) and say so. */
  async enforce(): Promise<string | undefined> {
    const url = await pageUrl(this.call);
    if (this.allows(url)) return undefined;
    if (url.trim()) {
      await this.call("agent_browser_back", {}).catch(() => undefined);
      if (this.allows(await pageUrl(this.call))) return `${this.refusal(url)} The browser went back; its output was withheld.`;
    }
    await this.call("agent_browser_open", { url: "about:blank" }).catch(() => undefined);
    return `${this.refusal(url)} The browser was sent to a blank page; its output was withheld.`;
  }
}

/** Thrown instead of an image when a daemon-side screenshot cannot be shown to be of a page inside allowedDomains. */
export class ScreenshotWithheldError extends PennyError {
  constructor(url: string) {
    super(`screenshot withheld: ${describeTarget(url)} is outside this task's allowedDomains (or its address could not be read)`, "page_not_allowed", 403);
  }
}

/**
 * `driver` with its screenshots held to the task's allowedDomains. Daemon-side captures (question screenshots,
 * take_screenshot_artifact, escalation and vision looks) use the driver directly, outside the proxy's guard, and a
 * page can move off the list between the agent's last proxied call and the capture (a redirect while a question
 * waits). The page's address is read before and after the capture; unless both are http(s) pages on the list (a
 * neutral page such as about:blank cannot show where its content came from), the image is
 * discarded and ScreenshotWithheldError thrown, so it is neither saved nor sent to a model. Every other call is
 * passed through unchanged. Without an allowlist the driver is returned as is.
 */
export function guardScreenshots(driver: BrowserDriver, allowedDomains: readonly string[] | undefined): BrowserDriver {
  const domains = domainPolicy(allowedDomains);
  if (domains === undefined) return driver;
  // Stricter than navigation: an about:blank or about:srcdoc page (or data:, chrome-error:) can show content from
  // an off-list origin that its address does not reveal, so a capture needs an http(s) page on the list.
  const check = async (): Promise<void> => {
    const url = (await driver.url().catch(() => "")).trim();
    if (!/^https?:\/\//i.test(url) || domains.length === 0 || !isUrlAllowed(url, domains)) throw new ScreenshotWithheldError(url);
  };
  const guarded: BrowserDriver = {
    fill: (selector, text) => driver.fill(selector, text),
    type: (selector, text) => driver.type(selector, text),
    press: (key) => driver.press(key),
    click: (selector) => driver.click(selector),
    snapshot: (opts) => driver.snapshot(opts),
    url: () => driver.url(),
    title: () => driver.title(),
    evalJs: (script) => driver.evalJs(script),
    getText: (selector) => driver.getText(selector),
    async screenshot(opts) {
      await check();
      const png = await driver.screenshot(opts);
      await check();
      return png;
    },
  };
  const open = driver.open?.bind(driver);
  if (open) guarded.open = (url) => open(url);
  return guarded;
}
