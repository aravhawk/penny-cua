import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { paths as makePaths, type Paths } from "../config/paths.js";
import { buildPrompt } from "../engine/prompt.js";
import { findChrome, resolveAgentBrowser } from "./binary.js";
import { createBrowserFactory } from "./env.js";

const config = configSchema.parse({});
const hasBrowser = Boolean(resolveAgentBrowser() && findChrome(config));
const tokens = (value: unknown): number => Math.ceil((typeof value === "string" ? value : JSON.stringify(value)).length / 4);

const field = (label: string, name: string, hidden = ""): string => `<label>${label} <input name="${name}" value="${hidden}"></label>`;
const page = (title: string, body: string): string => `<html><title>${title}</title><body><h1>${title}</h1>${body}</body></html>`;

/** A three-step signup: details, address, confirmation. Each step carries the earlier answers forward as hidden fields. */
function site(req: { url?: string }): string {
  const url = new URL(req.url ?? "/", "http://x");
  const carried = [...url.searchParams].map(([k, v]) => `<input type="hidden" name="${k}" value="${v}">`).join("");
  if (url.pathname === "/address") {
    return page("Address", `<form action="/confirm">${carried}${field("Street", "street")}${field("City", "city")}${field("ZIP code", "zip")}<label>Country <select name="country"><option>Canada</option><option>United States</option></select></label><button>Continue</button></form>`);
  }
  if (url.pathname === "/confirm") {
    return page("Confirm", `<p>Ready to register ${url.searchParams.get("name")}.</p><form action="/done">${carried}<button>Place order</button></form>`);
  }
  if (url.pathname === "/done") {
    const ok = ["name", "email", "phone", "plan", "terms", "street", "city", "zip", "country"].every((k) => url.searchParams.get(k));
    return page(ok ? `Registered: ${url.searchParams.get("name")}` : "Incomplete", "");
  }
  return page("Sign up", `<form action="/address">${field("Full name", "name")}${field("Email", "email")}${field("Phone", "phone")}<label>Plan <select name="plan"><option value="">Choose</option><option>Free</option><option>Pro</option></select></label><label><input type="checkbox" name="terms" value="yes"> Accept terms</label><button>Continue</button></form>`);
}

interface Tally {
  turns: number;
  resultTokens: number;
  inputTokens: number;
}

const ref = (text: string, role: string, name: string): string => {
  const match = new RegExp(`- ${role} " ?${name}[^"]*"[^\\n]*?ref=(e\\d+)`).exec(text);
  if (!match?.[1]) throw new Error(`no ${role} "${name}" in:\n${text}`);
  return "@" + match[1];
};

describe.skipIf(!hasBrowser)("turns and tokens on a scripted three-page signup (real browser)", () => {
  let dir: string;
  let origin: string;
  let server: Server;
  let rpc: Server;
  let rpcUrl: string;
  let paths: Paths;
  let extraActions = 0;
  let fixed = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "penny-bench-"));
    paths = makePaths(dir);
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(site(req));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    rpc = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        const parsed = JSON.parse(body) as { text?: string; extra?: number };
        if (req.url === "/actions") extraActions += parsed.extra ?? 0;
        res.end(JSON.stringify({ text: parsed.text ?? "" }));
      });
    });
    await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
    rpcUrl = `http://127.0.0.1:${(rpc.address() as { port: number }).port}`;
    const upstream = (await import("@modelcontextprotocol/sdk/types.js")).ListToolsResultSchema;
    void upstream;
  });

  afterAll(() => {
    server.close();
    rpc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function session(script: (call: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<void>): Promise<Tally> {
    const factory = createBrowserFactory(configSchema.parse({ browser: { headless: true, args: process.env["CI"] ? ["--no-sandbox"] : [] } }), paths);
    const env = await factory({ taskId: "bench", spec: { prompt: "x", desktop: false }, rpc: { endpoint: rpcUrl, token: "t" }, taskDir: dir, log: () => undefined });
    const server = env.mcpServers[0]!;
    const client = new Client({ name: "bench", version: "0" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...server.env } }));
    const listed = (await client.listTools()).tools;
    fixed = tokens(listed) + tokens(buildPrompt({ spec: { prompt: "Sign up Ann Lee on the demo site and report the confirmation." }, limits: { maxSteps: 60, timeoutSec: 900 } }));
    const tally: Tally = { turns: 0, resultTokens: 0, inputTokens: 0 };
    let history = 0;
    try {
      await script(async (name, args = {}) => {
        await new Promise((r) => setTimeout(r, 300));
        const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
        const text = result.content.map((c) => c.text).join("\n");
        tally.turns += 1;
        tally.inputTokens += fixed + history;
        tally.resultTokens += tokens(text);
        history += tokens({ name, args }) + tokens(text);
        return text;
      });
    } finally {
      await client.close();
      await env.cleanup();
    }
    return tally;
  }

  const verify = async (call: (name: string, args?: Record<string, unknown>) => Promise<string>): Promise<void> => {
    expect(await call("agent_browser_eval", { script: "document.title" })).toContain("Registered: Ann Lee");
  };

  const single = (call: (name: string, args?: Record<string, unknown>) => Promise<string>) => async () => {
    await call("agent_browser_open", { url: origin });
    let s = await call("agent_browser_snapshot");
    await call("agent_browser_fill", { selector: ref(s, "textbox", "Full name"), text: "Ann Lee" });
    await call("agent_browser_fill", { selector: ref(s, "textbox", "Email"), text: "ann@example.com" });
    await call("agent_browser_fill", { selector: ref(s, "textbox", "Phone"), text: "5551234" });
    await call("agent_browser_select", { selector: ref(s, "combobox", "Plan"), values: ["Pro"] });
    await call("agent_browser_click", { selector: ref(s, "checkbox", "Accept terms") });
    await call("agent_browser_click", { selector: ref(s, "button", "Continue") });
    s = await call("agent_browser_snapshot");
    await call("agent_browser_fill", { selector: ref(s, "textbox", "Street"), text: "1 Main St" });
    await call("agent_browser_fill", { selector: ref(s, "textbox", "City"), text: "Springfield" });
    await call("agent_browser_fill", { selector: ref(s, "textbox", "ZIP code"), text: "12345" });
    await call("agent_browser_select", { selector: ref(s, "combobox", "Country"), values: ["Canada"] });
    await call("agent_browser_click", { selector: ref(s, "button", "Continue") });
    s = await call("agent_browser_snapshot");
    await call("agent_browser_click", { selector: ref(s, "button", "Place order") });
    await verify(call);
  };

  const batched = (call: (name: string, args?: Record<string, unknown>) => Promise<string>) => async () => {
    await call("agent_browser_open", { url: origin });
    let s = await call("agent_browser_snapshot");
    s = await call("agent_browser_fill_form", { fields: { "Full name": "Ann Lee", Email: "ann@example.com", Phone: "5551234", Plan: "Pro", "Accept terms": true }, submit: ref(s, "button", "Continue") });
    s = await call("agent_browser_fill_form", { fields: { Street: "1 Main St", City: "Springfield", "ZIP code": "12345", Country: "Canada" }, submit: ref(s, "button", "Continue") });
    await call("agent_browser_batch", { actions: [{ do: "click", ref: ref(s, "button", "Place order") }, { do: "wait_for_text", value: "Registered" }] });
    await verify(call);
  };

  it("finishes the same task in far fewer turns, fewer tool-result tokens and fewer input tokens", async () => {
    const before = await session((call) => single(call)());
    const after = await session((call) => batched(call)());
    const cut = (a: number, b: number): string => `${Math.round((1 - b / a) * 100)}%`;
    process.stdout.write(
      [
        "| scripted signup (3 pages) | turns | tool-result tokens | input tokens (sum over turns) |",
        "| --- | ---: | ---: | ---: |",
        `| one action per call | ${before.turns} | ${before.resultTokens} | ${before.inputTokens} |`,
        `| batch + fill_form | ${after.turns} | ${after.resultTokens} | ${after.inputTokens} |`,
        `| change | -${cut(before.turns, after.turns)} | -${cut(before.resultTokens, after.resultTokens)} | -${cut(before.inputTokens, after.inputTokens)} |`,
      ].join("\n") + "\n",
    );
    expect(after.turns).toBeLessThanOrEqual(before.turns / 2);
    expect(after.resultTokens).toBeLessThan(before.resultTokens);
    expect(after.inputTokens).toBeLessThan(before.inputTokens);
    expect(extraActions).toBe(5 + 4 + 1);
  }, 180_000);
});
