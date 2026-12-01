import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { paths as makePaths } from "../config/paths.js";
import { findChrome, resolveAgentBrowser } from "./binary.js";
import { createBrowserFactory } from "./env.js";

const config = configSchema.parse({});
const hasBrowser = Boolean(resolveAgentBrowser() && findChrome(config));

type ToolText = { isError?: boolean; content: Array<{ type: string; text?: string }> };
const textOf = (r: ToolText): string => r.content.map((p) => p.text ?? "").join("\n");

/**
 * End to end with agent-browser and Chromium: a task with allowedDomains on the default profile launches (it
 * used to fail with "--allowed-domains is not supported with --profile"), and the proxy keeps it on the allowed host.
 * 127.0.0.1 is allowed; "localhost" reaches the same server under a host that is not.
 */
describe.skipIf(!hasBrowser)("allowedDomains in a real browser with the default profile", () => {
  let dir: string;
  let site: Server;
  let port = 0;
  let rpc: Server;
  let rpcUrl = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "penny-domains-"));
    site = createServer((req, res) => {
      if (req.url === "/go-away") {
        res.writeHead(302, { location: `http://localhost:${port}/away` });
        res.end();
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(`<html><title>Page ${req.headers.host ?? ""}</title><body><a href="http://localhost:${port}/away">Leave</a></body></html>`);
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    port = (site.address() as { port: number }).port;
    rpc = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(req.url === "/redact" ? body : "{}");
      });
    });
    await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
    rpcUrl = `http://127.0.0.1:${(rpc.address() as { port: number }).port}`;
  });

  afterAll(() => {
    site.close();
    rpc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("launches, allows the listed host, and blocks or reverses navigation to any other", async () => {
    const factory = createBrowserFactory(configSchema.parse({ browser: { headless: true, args: process.env["CI"] ? ["--no-sandbox"] : [] }, vision: { enabled: false } }), makePaths(dir));
    const env = await factory({ taskId: "task_domains", spec: { prompt: "x", desktop: false, allowedDomains: ["127.0.0.1"] }, rpc: { endpoint: rpcUrl, token: "t" }, taskDir: dir, log: () => undefined });
    const server = env.mcpServers[0]!;
    expect(server.env["PENNY_ALLOWED_DOMAINS"]).toBe(JSON.stringify(["127.0.0.1"]));
    expect(server.env["AGENT_BROWSER_ALLOWED_DOMAINS"]).toBeUndefined();
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...server.env } }));
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolText> => (await client.callTool({ name, arguments: args })) as ToolText;
    try {
      const opened = await call("agent_browser_open", { url: `http://127.0.0.1:${port}/` });
      expect(opened.isError, textOf(opened)).toBeFalsy();
      expect(await env.driver.url()).toBe(`http://127.0.0.1:${port}/`);

      const read = await call("agent_browser_read", {});
      expect(read.isError, textOf(read)).toBeFalsy();
      expect(textOf(read)).toContain("Leave");
      const readAway = await call("agent_browser_read", { url: `http://127.0.0.1:${port}/go-away` });
      expect(readAway.isError).toBe(true);
      expect(textOf(readAway)).toMatch(/blocked http:\/\/localhost:\d+:.*withheld/);

      const refused = await call("agent_browser_open", { url: `http://localhost:${port}/` });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/penny-cua blocked http:\/\/localhost.*may only visit 127\.0\.0\.1/);
      expect(await env.driver.url()).toBe(`http://127.0.0.1:${port}/`);

      const snap = await call("agent_browser_snapshot", { interactive: true });
      const leave = /link "Leave" \[ref=(e\d+)\]/.exec(textOf(snap))?.[1];
      expect(leave, textOf(snap)).toBeTruthy();
      const clicked = await call("agent_browser_click", { selector: `@${leave}` });
      expect(clicked.isError).toBe(true);
      expect(textOf(clicked)).toMatch(/blocked http:\/\/localhost:\d+:.*went back/);
      expect(textOf(clicked)).not.toContain("/away");
      expect(await env.driver.url()).not.toContain("localhost");
    } finally {
      await client.close();
      await env.cleanup();
    }
  }, 90_000);
});
