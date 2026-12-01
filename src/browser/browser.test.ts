import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { detectDesktop, sessionType } from "../desktop/detect.js";
import { selfCommand } from "../util/self.js";
import { findChrome, resolveAgentBrowser } from "./binary.js";
import type { BrowserMode } from "./display.js";
import { createBrowserFactory } from "./env.js";
import { planLaunch, sanitizeProfileName } from "./launch.js";
import { redactResult } from "./proxy.js";
import type { Paths } from "../config/paths.js";
import { paths as makePaths } from "../config/paths.js";

const config = configSchema.parse({});
const HEADED: BrowserMode = { headless: false, env: { DISPLAY: ":7" }, reason: "test", session: "x11" };
const HEADLESS: BrowserMode = { headless: true, env: {}, reason: "test" };

describe("launch plan", () => {
  it("builds a headed, stealth, persistent-profile plan by default", () => {
    const plan = planLaunch(config, { prompt: "x", profile: "My Site!" }, { profilesDir: "/p", session: "pc-1", mode: HEADED });
    expect(plan.headless).toBe(false);
    expect(plan.env["DISPLAY"]).toBe(":7");
    expect(plan.config["headed"]).toBe(true);
    expect(plan.config["profile"]).toBe("/p/my-site");
    expect(String(plan.config["args"])).toContain("AutomationControlled");
    expect(plan.env["AGENT_BROWSER_SESSION"]).toBe("pc-1");
  });
  it("runs headless without display variables, and leaves allowed domains to penny's own guard", () => {
    const plan = planLaunch(config, { prompt: "x", allowedDomains: ["a.com", "b.com"] }, { profilesDir: "/p", session: "s", mode: HEADLESS });
    expect(plan.config["headed"]).toBe(false);
    // agent-browser refuses --allowed-domains together with --profile, and every task has a profile.
    expect(plan.env["AGENT_BROWSER_ALLOWED_DOMAINS"]).toBeUndefined();
    expect(plan.config["profile"]).toBe("/p/default");
    expect(JSON.stringify(plan.config)).not.toMatch(/allowed/i);
  });
  it("sanitizes profile names", () => {
    expect(sanitizeProfileName("../../etc")).toBe("..-..-etc".replace(/\.\./g, "..").replace("..-..-", "..-..-"));
    expect(sanitizeProfileName("")).toBe("default");
  });
});

describe("desktop detection", () => {
  it("classifies sessions", () => {
    expect(sessionType({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe("wayland");
    expect(sessionType({ DISPLAY: ":0" }, "linux")).toBe("x11");
    expect(sessionType({}, "linux")).toBe("none");
    expect(sessionType({}, "darwin")).toBe("macos");
  });
  it("degrades to semantic-only on Wayland", () => {
    const caps = detectDesktop(config, { env: { WAYLAND_DISPLAY: "wayland-0", PATH: process.env["PATH"] }, plat: "linux", statusProbe: () => ({ ok: true, text: "ok" }) });
    if (!caps.available) return;
    expect(caps.semanticActions).toBe(true);
    expect(caps.pointerInput).toBe(false);
    expect(caps.notes.join(" ")).toMatch(/Wayland/);
  });
  it("reports unavailable without a graphical session", () => {
    const caps = detectDesktop(config, { env: {}, plat: "linux" });
    expect(caps.available).toBe(false);
  });
});

describe("redactResult", () => {
  it("redacts text and structured content, fails closed", async () => {
    const out = await redactResult(
      { content: [{ type: "text", text: "pw=hunter22" }, { type: "image", data: "AAAA", mimeType: "image/png" }], structuredContent: { v: "hunter22" } },
      async (t) => t.replaceAll("hunter22", "[REDACTED]"),
    );
    expect(out.content[0]).toMatchObject({ text: "pw=[REDACTED]" });
    expect(out.structuredContent).toEqual({ v: "[REDACTED]" });
    const failed = await redactResult({ content: [{ type: "text", text: "x" }] }, async () => {
      throw new Error("down");
    });
    expect(failed.isError).toBe(true);
  });
});

const hasBrowser = Boolean(resolveAgentBrowser() && findChrome(config));

describe.skipIf(!hasBrowser)("real browser (agent-browser + Chromium)", () => {
  let dir: string;
  let site: Server;
  let url: string;
  let redactRpc: Server;
  let rpcUrl: string;
  let p: Paths;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "penny-browser-"));
    p = makePaths(dir);
    writeFileSync(join(dir, "login.html"), "x");
    site = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end('<html><title>Login</title><body><form><input type=email placeholder=Email><input type=password placeholder=Password><button type=button>Go</button></form></body></html>');
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
    redactRpc = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        const { text } = JSON.parse(body) as { text: string };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ text: text.replaceAll("s3cret-xyz", "[REDACTED]") }));
      });
    });
    await new Promise<void>((r) => redactRpc.listen(0, "127.0.0.1", r));
    rpcUrl = `http://127.0.0.1:${(redactRpc.address() as { port: number }).port}`;
  });

  afterAll(() => {
    site.close();
    redactRpc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("fills secrets directly, and the redacting proxy hides them from the agent", async () => {
    const factory = createBrowserFactory(configSchema.parse({ browser: { headless: true, args: process.env["CI"] ? ["--no-sandbox"] : [] } }), p);
    const env = await factory({ taskId: "tsk1", spec: { prompt: "x", desktop: false }, rpc: { endpoint: rpcUrl, token: "t" }, taskDir: dir, log: () => undefined });
    const self = selfCommand();
    expect(env.mcpServers[0]?.args.at(-1)).toBe("browser-mcp");
    const server = env.mcpServers[0]!;
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...server.env } }));
    try {
      expect(self.command).toBeTruthy();
      await client.callTool({ name: "agent_browser_open", arguments: { url } });
      const snap = (await client.callTool({ name: "agent_browser_snapshot", arguments: { interactive: true } })) as { content: Array<{ text: string }> };
      const pwRef = /textbox "Password" \[ref=(e\d+)\]/.exec(snap.content[0]!.text)?.[1];
      expect(pwRef, JSON.stringify(snap)).toBeTruthy();

      const goRef = /button "Go" \[ref=(e\d+)\]/.exec(snap.content[0]!.text)?.[1];
      const clicked = (await client.callTool({ name: "agent_browser_click", arguments: { selector: `@${goRef}` } })) as { isError?: boolean };
      expect(clicked.isError).toBeFalsy();

      await env.driver.fill(`@${pwRef}`, "s3cret-xyz");
      expect(await env.driver.evalJs(`document.querySelector('input[type=password]').value`)).toBe("s3cret-xyz");
      expect(await env.driver.title()).toBe("Login");

      const leak = (await client.callTool({ name: "agent_browser_eval", arguments: { script: "document.querySelector('input[type=password]').value" } })) as { content: Array<{ text: string }> };
      const joined = JSON.stringify(leak);
      expect(joined).not.toContain("s3cret-xyz");
      expect(joined).toContain("[REDACTED]");
      const text = async (script: string): Promise<string> => ((await client.callTool({ name: "agent_browser_eval", arguments: { script } })) as { content: Array<{ text: string }> }).content[0]!.text;
      expect(await text("document.title")).toContain("Login");
      expect(await text("const t = document.title;\nreturn t")).toContain("Login");
      expect(await text("const t = await Promise.resolve(document.title); return [t]")).toContain("Login");
      expect(await text("return document.querySelector('input[type=password]').value")).not.toContain("s3cret-xyz");
      const shot = await env.driver.screenshot();
      expect(shot.subarray(1, 4).toString()).toBe("PNG");
    } finally {
      await client.close();
      await env.cleanup();
    }
  }, 90_000);
});
