import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { isUrlAllowed, NavigationGuard, parseAllowedDomains } from "./domains.js";
import { planLaunch } from "./launch.js";
import { guardedCall } from "./proxy.js";

/**
 * Regression: start_task with allowedDomains failed at launch with "--allowed-domains is not supported with
 * --profile", because every task has a profile ("default" unless set). penny-cua now enforces the allowlist itself.
 */
const text = (result: CallToolResult): string => result.content.map((p) => (p.type === "text" ? p.text : "")).join("");

/** A fake agent-browser: tracks the page URL and which tools ran. Clicking `@offsite` follows a link to another site. */
function fakeUpstream(start = "https://shop.example.test/") {
  const state = { url: start, ran: [] as string[] };
  const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    state.ran.push(name);
    switch (name) {
      case "agent_browser_get_url":
        return { content: [{ type: "text", text: state.url }] };
      case "agent_browser_open":
      case "agent_browser_tab_new":
        state.url = String(args["url"]);
        return { content: [{ type: "text", text: `opened ${state.url}` }] };
      case "agent_browser_click":
        if (args["selector"] === "@offsite") state.url = "https://tracker.example.invalid/landing";
        return { content: [{ type: "text", text: "clicked" }] };
      case "agent_browser_back":
        state.url = "https://shop.example.test/";
        return { content: [{ type: "text", text: "back" }] };
      case "agent_browser_snapshot":
        return { content: [{ type: "text", text: `- heading "page at ${state.url}" [ref=e1]` }] };
      default:
        return { content: [{ type: "text", text: "ok" }] };
    }
  };
  return { state, call };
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
    expect(parseAllowedDomains(" Shop.Example.test, *.cdn.example.test ,https://pay.example.test/checkout,,shop.example.test")).toEqual(["shop.example.test", "cdn.example.test", "pay.example.test"]);
    expect(parseAllowedDomains(undefined)).toEqual([]);
  });

  it("allows listed hosts and their subdomains, and neutral browser pages", () => {
    const d = ["example.test"];
    for (const url of ["https://example.test/", "http://www.example.test/a?b=1", "https://a.b.example.test", "example.test/path", "about:blank", "chrome-error://chromewebdata/", ""]) expect(isUrlAllowed(url, d), url).toBe(true);
  });

  it("refuses other hosts, look-alikes and non-web schemes", () => {
    const d = ["example.test"];
    for (const url of ["https://example.invalid/", "https://notexample.test/", "https://example.test.evil.invalid/", "file:///etc/passwd", "javascript:alert(1)", "chrome://settings"]) expect(isUrlAllowed(url, d), url).toBe(false);
  });

  it("allows everything when no list is set", () => {
    expect(isUrlAllowed("https://anything.invalid/", [])).toBe(true);
  });
});

describe("NavigationGuard (in the browser proxy)", () => {
  it("refuses to open a disallowed URL without ever calling agent-browser", async () => {
    const up = fakeUpstream();
    const call = guardedCall(up.call, "shop.example.test");
    for (const [name, args] of [
      ["agent_browser_open", { url: "https://evil.example.invalid/" }],
      ["agent_browser_tab_new", { url: "evil.example.invalid" }],
      ["agent_browser_read", { url: "https://evil.example.invalid/doc" }],
      ["agent_browser_batch", { actions: [{ do: "click", ref: "@e1" }, { do: "open", value: "https://evil.example.invalid/" }] }],
    ] as const) {
      const res = await call(name, { ...args });
      expect(res.isError, name).toBe(true);
      expect(text(res)).toMatch(/penny-cua blocked .*evil\.example\.invalid.*may only visit shop\.example\.test/);
    }
    expect(up.state.ran.filter((n) => n !== "agent_browser_get_url")).toEqual([]);
    expect(up.state.url).toBe("https://shop.example.test/");
  });

  it("lets allowed navigation through", async () => {
    const up = fakeUpstream();
    const call = guardedCall(up.call, ["shop.example.test"]);
    const res = await call("agent_browser_open", { url: "https://www.shop.example.test/cart" });
    expect(res.isError).toBeFalsy();
    expect(text(res)).toBe("opened https://www.shop.example.test/cart");
  });

  it("pulls the browser back off a disallowed page a click led to, and withholds that page's output", async () => {
    const up = fakeUpstream();
    const call = guardedCall(up.call, "shop.example.test");
    const res = await call("agent_browser_click", { selector: "@offsite" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/blocked https:\/\/tracker\.example\.invalid\/landing.*went back/);
    expect(up.state.ran).toContain("agent_browser_back");
    expect(up.state.url).toBe("https://shop.example.test/");
  });

  it("falls back to a blank page when going back does not leave the disallowed site", async () => {
    const up = fakeUpstream("https://evil.example.invalid/");
    const guard = new NavigationGuard(["shop.example.test"], async (name, args) => (name === "agent_browser_back" ? { content: [] } : up.call(name, args)));
    expect(await guard.enforce()).toMatch(/blocked/);
    expect(up.state.url).toBe("about:blank");
  });

  it("passes every call straight through when the task has no allowlist", async () => {
    const up = fakeUpstream();
    const call = guardedCall(up.call, "");
    expect(call).toBe(up.call);
  });
});
