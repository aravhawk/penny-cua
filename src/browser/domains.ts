import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { pageUrl, type UpstreamCall } from "./batch.js";

/** Normalize a task's allowedDomains ("Example.com", "*.example.com", "https://example.com/x") to bare lowercase hosts. */
export function parseAllowedDomains(raw: string | readonly string[] | undefined): string[] {
  const list = typeof raw === "string" ? raw.split(",") : (raw ?? []);
  const out: string[] = [];
  for (const item of list) {
    let host = item.trim().toLowerCase();
    if (!host) continue;
    if (host.includes("://")) {
      try {
        host = new URL(host).hostname;
      } catch {
        continue;
      }
    }
    host = host.replace(/^\*\./, "").replace(/^\.+|\.+$/g, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** Pages a browser shows on its own (blank tab, error pages); never a site the agent could work on. */
const NEUTRAL = /^(about:|chrome-error:|data:,?$)/i;

/**
 * True when `url` may be visited under `domains`: an http(s) page whose host is a listed domain or a subdomain
 * of one, or a neutral browser page. Everything else (other hosts, file:, javascript:, chrome:) is refused.
 * An empty list allows everything.
 */
export function isUrlAllowed(url: string, domains: readonly string[]): boolean {
  if (domains.length === 0) return true;
  const trimmed = url.trim();
  if (!trimmed || NEUTRAL.test(trimmed)) return true;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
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

const blocked = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/**
 * Enforces a task's allowedDomains inside the browser proxy, in front of agent-browser. A tool call that would
 * load a disallowed URL is refused before it runs; after any other call the current page is checked, and if it
 * ended up on a disallowed site (a link, a redirect, script navigation) the browser is sent back and the call's
 * output is withheld, so the agent never reads that page.
 */
export class NavigationGuard {
  constructor(
    private readonly domains: readonly string[],
    private readonly call: UpstreamCall,
  ) {}

  get active(): boolean {
    return this.domains.length > 0;
  }

  private refusal(url: string): string {
    return `penny-cua blocked ${url.slice(0, 200)}: this task may only visit ${this.domains.join(", ")}. Stay on those sites.`;
  }

  /** Refusal for a call that would load a disallowed URL, else undefined. */
  check(name: string, args: Record<string, unknown>): CallToolResult | undefined {
    if (!this.active) return undefined;
    const key = URL_ARGS[name];
    const target = key ? args[key] : undefined;
    if (typeof target === "string" && target.trim() && !isUrlAllowed(target, this.domains)) return blocked(this.refusal(target));
    if (name === "agent_browser_batch" && Array.isArray(args["actions"])) {
      for (const action of args["actions"] as unknown[]) {
        const step = typeof action === "object" && action !== null ? (action as Record<string, unknown>) : {};
        if (step["do"] === "open" && typeof step["value"] === "string" && !isUrlAllowed(step["value"], this.domains)) return blocked(`Nothing ran: ${this.refusal(step["value"])}`);
      }
    }
    return undefined;
  }

  /** Run one upstream call under the guard: refuse disallowed targets up front, and pull the browser back off a disallowed page afterwards. */
  async run(name: string, args: Record<string, unknown>, upstream: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const refused = this.check(name, args);
    if (refused) return refused;
    const result = await upstream();
    if (!this.active || name === "agent_browser_read") return result;
    const escaped = await this.enforce();
    return escaped ? blocked(escaped) : result;
  }

  /** If the current page is outside the allowed domains, go back (or to a blank page) and say so. */
  async enforce(): Promise<string | undefined> {
    const url = await pageUrl(this.call);
    if (isUrlAllowed(url, this.domains)) return undefined;
    await this.call("agent_browser_back", {}).catch(() => undefined);
    const after = await pageUrl(this.call);
    if (!isUrlAllowed(after, this.domains)) await this.call("agent_browser_open", { url: "about:blank" }).catch(() => undefined);
    return `${this.refusal(url)} The browser went back; its output was withheld.`;
  }
}
