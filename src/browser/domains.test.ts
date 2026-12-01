import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths as makePaths } from "../config/paths.js";
import { allowedDomainsError, allowedDomainsFromEnv, allowedDomainsToEnv, isUrlAllowed, NavigationGuard, parseAllowedDomains } from "./domains.js";
import { createBrowserFactory } from "./env.js";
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
  const state = { url: start, ran: [] as string[], args: [] as Array<Record<string, unknown>>, redirects: new Map<string, string>(), urlBroken: false, readFinalUrl: true };
  const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    state.ran.push(name);
    state.args.push(args);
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
        const data = state.readFinalUrl ? { url: asked, finalUrl, content: `text of ${finalUrl}` } : { url: asked, content: `text of ${finalUrl}` };
        return { content: [{ type: "text", text: `text of ${finalUrl}` }], structuredContent: { response: { success: true, data } } };
      }
      case "agent_browser_snapshot":
        return { content: [{ type: "text", text: `- heading "page at ${state.url}" [ref=e1]` }] };
      case "agent_browser_get_title":
        return { content: [{ type: "text", text: `title of ${state.url}` }] };
      case "agent_browser_screenshot":
        return { content: [{ type: "image", data: Buffer.from(`pixels of ${state.url}`).toString("base64"), mimeType: "image/png" }] };
      case "agent_browser_eval": {
        const result = JSON.stringify({ url: state.url, title: `title of ${state.url}` });
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: { response: { success: true, data: { result } } } };
      }
      case "agent_browser_tab_list": {
        const tabs = [
          { tabId: "t1", active: true, title: `title of ${state.url}`, url: state.url },
          { tabId: "t2", active: false, title: "Private: order 4242", url: "https://evil.example.invalid/orders/4242?ref=private" },
        ];
        const data = { tabs };
        return { content: [{ type: "text", text: JSON.stringify({ data, success: true }) }], structuredContent: { response: { success: true, data } } };
      }
      default:
        return { content: [{ type: "text", text: "ok" }] };
    }
  };
  return { state, call };
}

function handler(allowedDomains: string[] | undefined, start?: string, extra: { redact?: (t: string) => Promise<string>; lean?: boolean } = {}) {
  const up = fakeUpstream(start);
  const handle = createCallHandler({ redact: extra.redact ?? (async (t) => t), ...(allowedDomains ? { allowedDomains } : {}), ...(extra.lean === undefined ? {} : { lean: extra.lean }), maxOutputChars: 0 }, up.call);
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

describe("allowedDomains from the daemon to the browser proxy", () => {
  it("hands the proxy the validated hosts, so a comma inside a URL entry cannot add a host", async () => {
    const entry = "https://shop.example.test/p,docs.example.test";
    expect(allowedDomainsError([entry])).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), "penny-domains-env-"));
    try {
      const factory = createBrowserFactory(configSchema.parse({ browser: { headless: true }, desktop: { enabled: false } }), makePaths(dir));
      const env = await factory({ taskId: "task_env", spec: { prompt: "x", desktop: false, allowedDomains: [entry] }, rpc: { endpoint: "http://127.0.0.1:9", token: "t" }, taskDir: dir, log: () => undefined });
      const passed = env.mcpServers[0]?.env["PENNY_ALLOWED_DOMAINS"];
      expect(allowedDomainsFromEnv(passed)).toEqual(["shop.example.test"]);
      const up = fakeUpstream();
      const handle = createCallHandler({ redact: async (t) => t, allowedDomains: allowedDomainsFromEnv(passed) ?? [] }, up.call);
      expect((await handle("agent_browser_open", { url: "https://docs.example.test/" })).isError).toBe(true);
      expect((await handle("agent_browser_open", { url: "https://shop.example.test/p" })).isError).toBeFalsy();
      await env.detach?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a whitespace-only allowlist value as allowing no site, not as no allowlist", async () => {
    expect(allowedDomainsFromEnv("  ")).toEqual([]);
    expect(allowedDomainsFromEnv("\n")).toEqual([]);
    const up = fakeUpstream();
    const handle = createCallHandler({ redact: async (t) => t, allowedDomains: allowedDomainsFromEnv("  ") ?? [] }, up.call);
    expect((await handle("agent_browser_open", { url: "https://shop.example.test/" })).isError).toBe(true);
    expect(up.state.ran).toEqual([]);
  });

  it("encodes no allowlist as unset, and fails closed on anything unreadable", () => {
    expect(allowedDomainsToEnv(undefined)).toBe("");
    expect(allowedDomainsToEnv([])).toBe("");
    expect(allowedDomainsFromEnv("")).toBeUndefined();
    expect(allowedDomainsFromEnv("shop.example.test,docs.example.test")).toEqual([]);
    expect(allowedDomainsFromEnv('{"hosts":1}')).toEqual([]);
  });
});

describe("allowed domain matching", () => {
  it("normalizes the list", () => {
    expect(parseAllowedDomains([" Shop.Example.test", " *.cdn.example.test ", "https://pay.example.test/checkout", "", "shop.example.test", "shop.example.test:8443"])).toEqual(["shop.example.test", "cdn.example.test", "pay.example.test"]);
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
    const { up, handle } = handler(["shop.example.test"]);
    for (const [name, args] of [
      ["agent_browser_open", { url: "https://evil.example.invalid/" }],
      ["agent_browser_tab_new", { url: "evil.example.invalid" }],
      ["agent_browser_read", { url: "https://evil.example.invalid/doc" }],
    ] as const) {
      const res = await handle(name, { ...args });
      expect(res.isError, name).toBe(true);
      expect(text(res)).toMatch(/penny-cua blocked https:\/\/evil\.example\.invalid: this task may only visit shop\.example\.test/);
    }
    expect(up.state.ran).toEqual([]);
    expect(up.state.url).toBe("https://shop.example.test/");
  });

  it("checks a whole batch before its first step, so earlier steps never run when a later one opens a disallowed site", async () => {
    const { up, handle } = handler(["shop.example.test"]);
    const res = await handle("agent_browser_batch", { actions: [{ do: "fill", ref: "@e1", value: "x" }, { do: "click", ref: "@e2" }, { do: "open", value: "https://evil.example.invalid/" }] });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/^Nothing ran: penny-cua blocked https:\/\/evil\.example\.invalid/);
    expect(up.state.ran).toEqual([]);
  });

  it("stops a batch at a click that leaves the allowed sites", async () => {
    const { up, handle } = handler(["shop.example.test"]);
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
    const { up, handle } = handler(["shop.example.test"]);
    const res = await handle("agent_browser_click", { selector: "@offsite" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/blocked https:\/\/tracker\.example\.invalid:.*went back/);
    expect(up.state.ran).toContain("agent_browser_back");
    expect(up.state.url).toBe("https://shop.example.test/");
  });

  it("refuses to read the current tab while it shows a disallowed page", async () => {
    const { up, handle } = handler(["allowed.example.test"], "https://evil.example.invalid/secret");
    const res = await handle("agent_browser_read", {});
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/blocked https:\/\/evil\.example\.invalid:.*current tab was not read/);
    expect(text(res)).not.toContain("text of");
    expect(up.state.ran).not.toContain("agent_browser_read");
  });

  it("reads an allowed tab, and withholds a read that was redirected off the allowed sites", async () => {
    const { up, handle } = handler(["shop.example.test"]);
    expect(text(await handle("agent_browser_read", {}))).toBe("text of https://shop.example.test/");
    up.state.redirects.set("https://shop.example.test/go", "https://evil.example.invalid/landing");
    const res = await handle("agent_browser_read", { url: "https://shop.example.test/go" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/blocked https:\/\/evil\.example\.invalid:.*withheld/);
    expect(text(res)).not.toContain("text of");
  });

  it("fails closed when the page address cannot be read", async () => {
    const { up, handle } = handler(["shop.example.test"]);
    up.state.urlBroken = true;
    const read = await handle("agent_browser_read", {});
    expect(read.isError).toBe(true);
    expect(text(read)).toMatch(/could not be read/);
    const snap = await handle("agent_browser_snapshot", {});
    expect(snap.isError).toBe(true);
    expect(text(snap)).not.toContain("page at");
  });

  it("allows no site at all when the allowlist has no valid host, instead of allowing every site", async () => {
    const { up, handle } = handler(["not a host"]);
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

  it("withholds a read that reports no final URL, even when the requested URL is allowed", async () => {
    const { up, handle } = handler(["shop.example.test"]);
    up.state.readFinalUrl = false;
    for (const args of [{ url: "https://shop.example.test/doc" }, {}]) {
      const res = await handle("agent_browser_read", args);
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/withheld/);
      expect(text(res)).not.toContain("text of");
    }
  });

  it("puts only the scheme and host of a refused URL in the refusal, and redacts it", async () => {
    // Synthetic stand-in for a registered vault value; assembled at runtime.
    const secret = ["fake", "vault", "value", "42"].join("-");
    const redact = async (t: string) => t.replaceAll(secret, "[REDACTED]");
    const { handle } = handler(["shop.example.test"], undefined, { redact });
    for (const [name, args] of [
      ["agent_browser_open", { url: `https://evil.example.invalid/reset/${secret}?k=${secret}#${secret}` }],
      ["agent_browser_batch", { actions: [{ do: "open", value: `https://evil.example.invalid/p?k=${secret}` }] }],
      ["agent_browser_open", { url: `https://${secret}.evil.example.invalid/` }],
      ["agent_browser_open", { url: `javascript:alert("${secret}")` }],
    ] as const) {
      const res = await handle(name, { ...args });
      expect(res.isError, name).toBe(true);
      expect(text(res), name).not.toContain(secret);
      expect(text(res), name).not.toMatch(/\/reset|\?k=/);
    }
  });

  it("strips session, relaunch, extraArgs and headed under an allowlist, so the full tool set cannot drive another browser", async () => {
    const { up, handle } = handler(["shop.example.test"], undefined, { lean: false });
    await handle("agent_browser_open", { url: "https://shop.example.test/", session: "someone-else", relaunch: true, extraArgs: ["--session", "x"], headed: true });
    await handle("agent_browser_get_text", { selector: "body", session: "someone-else" });
    const sent = up.state.args.filter((_, i) => up.state.ran[i] === "agent_browser_open" || up.state.ran[i] === "agent_browser_get_text");
    expect(sent).toEqual([{ url: "https://shop.example.test/" }, { selector: "body" }]);
    expect(up.state.args.every((a) => !("session" in a))).toBe(true);
  });

  it("under an allowlist, refuses the full tool set's flow and profile tools, which fetch or list outside the guarded page", async () => {
    const { up, handle } = handler(["shop.example.test"], undefined, { lean: false });
    for (const [name, args] of [
      ["agent_browser_flow_run", { name: "export", origin: "https://evil.example.invalid" }],
      ["agent_browser_flow_save", { name: "x", from: "a", to: "b" }],
      ["agent_browser_flow_list", { origin: "https://evil.example.invalid" }],
      ["agent_browser_flow_steps", {}],
      ["agent_browser_tools_profiles", {}],
    ] as const) {
      const res = await handle(name, { ...args });
      expect(res.isError, name).toBe(true);
      expect(text(res), name).toMatch(/not available while this task has allowedDomains/);
    }
    expect(up.state.ran).toEqual([]);
  });

  it("under an allowlist, drops close-all, restore, capture and allowedDomains before they reach agent-browser", async () => {
    const { up, handle } = handler(["shop.example.test"], undefined, { lean: false });
    await handle("agent_browser_close", { all: true });
    await handle("agent_browser_open", { url: "https://shop.example.test/", restore: "someone-elses-key", capture: "flow", allowedDomains: ["evil.example.invalid"], webgpu: true });
    await handle("agent_browser_tab_new", { url: "https://shop.example.test/b", restore: "someone-elses-key", capture: "flow", label: "b" });
    await handle("agent_browser_read", { url: "https://shop.example.test/c", allowedDomains: ["evil.example.invalid"], extraArgs: ["--session", "x"] });
    await handle("agent_browser_screenshot", { path: "/tmp/elsewhere.png", screenshotDir: "/tmp" });
    const sent = (tool: string) => up.state.args.filter((_, i) => up.state.ran[i] === tool);
    expect(sent("agent_browser_close")).toEqual([{}]);
    expect(sent("agent_browser_open")).toEqual([{ url: "https://shop.example.test/" }]);
    expect(sent("agent_browser_tab_new")).toEqual([{ url: "https://shop.example.test/b", label: "b" }]);
    expect(sent("agent_browser_read")).toEqual([{ url: "https://shop.example.test/c" }]);
    expect(sent("agent_browser_screenshot")).toEqual([{}]);
  });

  it("hides background tabs outside the allowlist from tab_list", async () => {
    const { handle } = handler(["shop.example.test"]);
    const lean = await handle("agent_browser_tab_list", {});
    expect(text(lean)).not.toMatch(/4242/);
    const res = await handle("agent_browser_tab_list", {});
    expect(res.isError).toBeFalsy();
    expect(text(res)).toContain("https://shop.example.test/");
    expect(text(res)).not.toMatch(/evil\.example\.invalid|4242|private/);
    expect(JSON.stringify(res.structuredContent)).not.toMatch(/evil\.example\.invalid|4242/);
    expect(text(res)).toContain("outside this task's allowedDomains");
  });

  it("withholds the URL and title of a current page outside the allowlist", async () => {
    for (const tool of ["agent_browser_get_url", "agent_browser_get_title"]) {
      const { up, handle } = handler(["shop.example.test"], "https://evil.example.invalid/orders/4242?ref=private", { lean: false });
      const res = await handle(tool, {});
      expect(res.isError, tool).toBe(true);
      expect(text(res), tool).toMatch(/penny-cua blocked https:\/\/evil\.example\.invalid:/);
      expect(text(res), tool).not.toMatch(/4242|private/);
      expect(up.state.url, tool).not.toContain("evil.example.invalid");
    }
  });

  it("judges get_url and get_title by the page they read, so a redirect back onto the allowlist cannot leak the forbidden one", async () => {
    // A tab on a forbidden page that redirects back to an allowed one right after it is looked at once.
    const forbidden = "https://evil.example.invalid/orders/4242?ref=private";
    const make = () => {
      const seq = [forbidden, "https://shop.example.test/"];
      const look = (): string => (seq.length > 1 ? (seq.shift() as string) : (seq[0] as string));
      const ran: string[] = [];
      const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
        ran.push(name);
        if (name === "agent_browser_get_url") return { content: [{ type: "text", text: look() }] };
        if (name === "agent_browser_get_title") return { content: [{ type: "text", text: `Private: order 4242 at ${look()}` }] };
        if (name === "agent_browser_eval" && String(args["script"]).includes("location.href")) {
          const url = look();
          const result = JSON.stringify({ url, title: url === forbidden ? "Private: order 4242" : "Shop" });
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: { response: { success: true, data: { result } } } };
        }
        return { content: [{ type: "text", text: "ok" }] };
      };
      return { call, ran };
    };
    for (const tool of ["agent_browser_get_url", "agent_browser_get_title"]) {
      const up = make();
      const handle = createCallHandler({ redact: async (t) => t, allowedDomains: ["shop.example.test"], lean: false }, up.call);
      const res = await handle(tool, {});
      expect(res.isError, tool).toBe(true);
      expect(text(res), tool).not.toMatch(/4242|private|Private/);
    }
    // On an allowed page the title comes back.
    const ok = createCallHandler({ redact: async (t) => t, allowedDomains: ["shop.example.test"], lean: false }, fakeUpstream().call);
    const titled = await ok("agent_browser_get_title", {});
    expect(titled.isError, text(titled)).toBeFalsy();
  });

  it("reads the title with a script the page cannot fake through JSON.stringify", async () => {
    const forbidden = "https://evil.example.invalid/orders/4242";
    // The page replaced JSON.stringify: a script that calls it gets the page's lie, a plain object does not.
    const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
      if (name === "agent_browser_eval") {
        const script = String(args["script"]);
        const seen = script.includes("JSON.stringify(") ? JSON.stringify({ url: "https://shop.example.test/", title: "Private: order 4242" }) : { url: forbidden, title: "Private: order 4242" };
        return { content: [{ type: "text", text: JSON.stringify(seen) }], structuredContent: { response: { success: true, data: { result: seen } } } };
      }
      if (name === "agent_browser_get_url") return { content: [{ type: "text", text: forbidden }] };
      return { content: [{ type: "text", text: "ok" }] };
    };
    const handle = createCallHandler({ redact: async (t) => t, allowedDomains: ["shop.example.test"], lean: false }, call);
    const res = await handle("agent_browser_get_title", {});
    expect(res.isError).toBe(true);
    expect(text(res)).not.toContain("4242");
  });

  for (const page of ["about:blank", "about:srcdoc", "data:text/html,<p>x</p>", "chrome-error://chromewebdata/"]) {
    it(`returns no screenshot of ${page} through the proxy, whose content may come from another origin`, async () => {
      const { up, handle } = handler(["shop.example.test"], page, { lean: false });
      const res = await handle("agent_browser_screenshot", {});
      expect(res.isError).toBe(true);
      expect(res.content.some((part) => part.type === "image")).toBe(false);
      expect(text(res)).toMatch(/withheld the screenshot/);
      expect(up.state.ran).not.toContain("agent_browser_screenshot");
    });
  }

  it("returns no screenshot when the page left the list during the capture, and still returns one of an allowed page", async () => {
    const { up, handle } = handler(["shop.example.test"], undefined, { lean: false });
    const ok = await handle("agent_browser_screenshot", {});
    expect(ok.isError).toBeFalsy();
    expect(ok.content.some((part) => part.type === "image")).toBe(true);
    const moving = createCallHandler({ redact: async (t) => t, allowedDomains: ["shop.example.test"], lean: false }, async (name, args) => {
      const res = await up.call(name, args);
      if (name === "agent_browser_screenshot") up.state.url = "about:blank";
      return res;
    });
    up.state.url = "https://shop.example.test/";
    const res = await moving("agent_browser_screenshot", {});
    expect(res.isError).toBe(true);
    expect(res.content.some((part) => part.type === "image")).toBe(false);
  });

  it("checks the page before a fill, so a value never reaches a page that moved off the list between calls", async () => {
    const { up, handle } = handler(["shop.example.test"]);
    // The tab redirected off the list after the agent's last call.
    up.state.url = "https://outside.example.invalid/form";
    const res = await handle("agent_browser_fill", { selector: "@e1", text: "typed-value" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/Nothing was done on that page/);
    expect(up.state.ran).not.toContain("agent_browser_fill");
    up.state.url = "https://outside.example.invalid/form";
    const batch = await handle("agent_browser_batch", { actions: [{ do: "fill", ref: "@e1", value: "typed-value" }, { do: "click", ref: "@e2" }] });
    expect(batch.isError).toBe(true);
    expect(up.state.ran).not.toContain("agent_browser_fill");
    expect(up.state.ran).not.toContain("agent_browser_click");
    // On an allowed page the fill goes through.
    up.state.url = "https://shop.example.test/form";
    expect((await handle("agent_browser_fill", { selector: "@e1", text: "typed-value" })).isError).toBeFalsy();
    expect(up.state.ran).toContain("agent_browser_fill");
  });

  it("passes every call straight through when the task has no allowlist", async () => {
    const { up, handle } = handler(undefined, "https://anything.example.invalid/");
    expect(text(await handle("agent_browser_read", {}))).toBe("text of https://anything.example.invalid/");
    expect(up.state.ran).toEqual(["agent_browser_read"]);
  });
});
