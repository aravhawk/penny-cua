import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { allowedDomainsError, isUrlAllowed, NavigationGuard, parseAllowedDomains } from "./domains.js";
import { planLaunch } from "./launch.js";
import { createCallHandler } from "./proxy.js";

/**
 * Regression: start_task with allowedDomains failed at launch with "--allowed-domains is not supported with
 * --profile", because every task has a profile ("default" unless set). penny-cua now enforces the allowlist itself,
 * in the browser proxy's call handler (the same function the MCP server runs).
 */
const text = (result: CallToolResult): string => result.content.map((p) => (p.type === "text" ? p.text : "")).join("");

/** A fake agent-browser: tracks the page URL and which tools ran. Clicking `@offsite` follows a link to another site. */
function fakeUpstream(start = "https://shop.example.test/") {
  const state = { url: start, ran: [] as string[], redirects: new Map<string, string>(), urlBroken: false };
  const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    state.ran.push(name);
    switch (name) {
      case "agent_browser_get_url":
        if (state.urlBroken) throw new Error("daemon unreachable");
        return { content: [{ type: "text", text: state.url }] };
      case "agent_browser_open":
      case "agent_browser_tab_new":
        state.url = String(args["url"]);
        return { content: [{ type: "text", text: `opened ${state.url}` }] };
      case "agent_browser_click":
        if (args["selector"] === "@offsite") state.url = "https://tracker.example.invalid/landing";
        return { content: [{ type: "text", text: "clicked" }] };
      case "agent_browser_fill":
        return { content: [{ type: "text", text: "filled" }] };
      case "agent_browser_back":
        state.url = "https://shop.example.test/";
        return { content: [{ type: "text", text: "back" }] };
      case "agent_browser_read": {
        const asked = typeof args["url"] === "string" ? args["url"] : state.url;
        const finalUrl = state.redirects.get(asked) ?? asked;
        return { content: [{ type: "text", text: `text of ${finalUrl}` }], structuredContent: { response: { success: true, data: { url: asked, finalUrl, content: `text of ${finalUrl}` } } } };
      }
      case "agent_browser_snapshot":
        return { content: [{ type: "text", text: `- heading "page at ${state.url}" [ref=e1]` }] };
      default:
        return { content: [{ type: "text", text: "ok" }] };
    }
  };
  return { state, call };
}

function handler(allowedDomains: string | string[], start?: string) {
  const up = fakeUpstream(start);
  const handle = createCallHandler({ redact: async (t) => t, allowedDomains, maxOutputChars: 0 }, up.call);
  return { up, handle };
}

describe("allowedDomains with the default profile", () => {
  it("launches without agent-browser's --allowed-domains, which refuses to run with --profile", () => {
    const mode = { headless: true, env: {}, reason: "test" };
    const plan = planLaunch(configSchema.parse({}), { prompt: "x", allowedDomains: ["shop.example.test"] }, { profilesDir: "/p", session: "s", mode });
    expect(plan.config["profile"]).toBe("/p/default");
    expect(plan.env).not.toHaveProperty("AGENT_BROWSER_ALLOWED_DOMAINS");
    expect(Object.keys(plan.config).join(",")).not.toMatch(/allowed/i);
  });
});

describe("allowed domain matching", () => {
  it("normalizes the list", () => {
    expect(parseAllowedDomains(" Shop.Example.test, *.cdn.example.test ,https://pay.example.test/checkout,,shop.example.test,shop.example.test:8443")).toEqual(["shop.example.test", "cdn.example.test", "pay.example.test"]);
    expect(parseAllowedDomains(undefined)).toEqual([]);
  });

  it("allows listed hosts and their subdomains, and neutral browser pages", () => {
    const d = ["example.test"];
    for (const url of ["https://example.test/", "http://www.example.test/a?b=1", "https://a.b.example.test", "example.test/path", "example.test:8443/x", "www.example.test:8443", "about:blank", "chrome-error://chromewebdata/"]) expect(isUrlAllowed(url, d), url).toBe(true);
  });

  it("refuses other hosts, look-alikes, non-web schemes and an unknown address", () => {
    const d = ["example.test"];
    for (const url of ["https://example.invalid/", "https://notexample.test/", "https://example.test.evil.invalid/", "evil.invalid:8443/x", "file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "", "  "]) expect(isUrlAllowed(url, d), url).toBe(false);
  });

  it("allows everything when no list is set", () => {
    expect(isUrlAllowed("https://anything.invalid/", [])).toBe(true);
  });

  it("names entries that are not host names, so a task cannot start with an allowlist that allows nothing it meant to", () => {
    expect(allowedDomainsError(["shop.example.test", "*.cdn.example.test", "https://pay.example.test/x"])).toBeUndefined();
    expect(allowedDomainsError([])).toBeUndefined();
    for (const bad of [["not a host"], ["*"], ["shop.example.test", "exa mple.test"], ["https://"], [""], ["http://[::1"]]) expect(allowedDomainsError(bad), JSON.stringify(bad)).toMatch(/allowedDomains/);
  });
});

describe("allowedDomains guard in the proxy's call handler", () => {
  it("refuses to open a disallowed URL without ever calling agent-browser", async () => {
    const { up, handle } = handler("shop.example.test");
    for (const [name, args] of [
      ["agent_browser_open", { url: "https://evil.example.invalid/" }],
      ["agent_browser_tab_new", { url: "evil.example.invalid" }],
      ["agent_browser_read", { url: "https://evil.example.invalid/doc" }],
    ] as const) {
      const res = await handle(name, { ...args });
      expect(res.isError, name).toBe(true);
      expect(text(res)).toMatch(/penny-cua blocked .*evil\.example\.invalid.*may only visit shop\.example\.test/);
    }
    expect(up.state.ran).toEqual([]);
    expect(up.state.url).toBe("https://shop.example.test/");
  });

  it("checks a whole batch before its first step, so earlier steps never run when a later one opens a disallowed site", async () => {
    const { up, handle } = handler("shop.example.test");
    const res = await handle("agent_browser_batch", { actions: [{ do: "fill", ref: "@e1", value: "x" }, { do: "click", ref: "@e2" }, { do: "open", value: "https://evil.example.invalid/" }] });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/^Nothing ran: penny-cua blocked https:\/\/evil\.example\.invalid/);
    expect(up.state.ran).toEqual([]);
  });

  it("stops a batch at a click that leaves the allowed sites", async () => {
    const { up, handle } = handler("shop.example.test");
    const res = await handle("agent_browser_batch", { actions: [{ do: "click", ref: "@offsite" }, { do: "fill", ref: "@e1", value: "x" }] });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/Failed at step 1 of 2 .*blocked https:\/\/tracker\.example\.invalid/s);
    expect(up.state.ran).not.toContain("agent_browser_fill");
    expect(up.state.url).toBe("https://shop.example.test/");
  });

  it("lets allowed navigation through", async () => {
    const { handle } = handler(["shop.example.test"]);
    const res = await handle("agent_browser_open", { url: "https://www.shop.example.test/cart" });
    expect(res.isError).toBeFalsy();
    expect(text(res)).toBe("opened https://www.shop.example.test/cart");
  });

  it("pulls the browser back off a disallowed page a click led to, and withholds that page's output", async () => {
    const { up, handle } = handler("shop.example.test");
    const res = await handle("agent_browser_click", { selector: "@offsite" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/blocked https:\/\/tracker\.example\.invalid\/landing.*went back/);
    expect(up.state.ran).toContain("agent_browser_back");
    expect(up.state.url).toBe("https://shop.example.test/");
  });

  it("refuses to read the current tab while it shows a disallowed page", async () => {
    const { up, handle } = handler("allowed.example.test", "https://evil.example.invalid/secret");
    const res = await handle("agent_browser_read", {});
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/blocked https:\/\/evil\.example\.invalid\/secret.*current tab was not read/);
    expect(text(res)).not.toContain("text of");
    expect(up.state.ran).not.toContain("agent_browser_read");
  });

  it("reads an allowed tab, and withholds a read that was redirected off the allowed sites", async () => {
    const { up, handle } = handler("shop.example.test");
    expect(text(await handle("agent_browser_read", {}))).toBe("text of https://shop.example.test/");
    up.state.redirects.set("https://shop.example.test/go", "https://evil.example.invalid/landing");
    const res = await handle("agent_browser_read", { url: "https://shop.example.test/go" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/blocked https:\/\/evil\.example\.invalid\/landing.*withheld/);
    expect(text(res)).not.toContain("text of");
  });

  it("fails closed when the page address cannot be read", async () => {
    const { up, handle } = handler("shop.example.test");
    up.state.urlBroken = true;
    const read = await handle("agent_browser_read", {});
    expect(read.isError).toBe(true);
    expect(text(read)).toMatch(/could not be read/);
    const snap = await handle("agent_browser_snapshot", {});
    expect(snap.isError).toBe(true);
    expect(text(snap)).not.toContain("page at");
  });

  it("allows no site at all when the allowlist has no valid host, instead of allowing every site", async () => {
    const { up, handle } = handler("not a host");
    const res = await handle("agent_browser_open", { url: "https://shop.example.test/" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/may only visit no site/);
    expect(up.state.ran).toEqual([]);
  });

  it("falls back to a blank page when going back does not leave the disallowed site", async () => {
    const up = fakeUpstream("https://evil.example.invalid/");
    const guard = new NavigationGuard(["shop.example.test"], async (name, args) => (name === "agent_browser_back" ? { content: [] } : up.call(name, args)));
    expect(await guard.enforce()).toMatch(/blank page/);
    expect(up.state.url).toBe("about:blank");
  });

  it("passes every call straight through when the task has no allowlist", async () => {
    const { up, handle } = handler("", "https://anything.example.invalid/");
    expect(text(await handle("agent_browser_read", {}))).toBe("text of https://anything.example.invalid/");
    expect(up.state.ran).toEqual(["agent_browser_read"]);
  });
});
