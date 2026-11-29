/**
 * Minimal stdio MCP server standing in for agent-browser in tests: browser_snapshot, browser_eval.
 * Behaviour is steered by env: FAKE_BROWSER_LEAK makes browser_eval return that string (to test redaction proxies).
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { McpServerSpec } from "../../src/types.js";
import { tsxImportUrl } from "./mock-acp-agent.js";

const SELF = join(dirname(fileURLToPath(import.meta.url)), "fake-browser-mcp.ts");

export function fakeBrowserMcpSpec(env: Record<string, string> = {}): McpServerSpec {
  return { name: "agent-browser", command: process.execPath, args: ["--import", tsxImportUrl(), SELF], env };
}

async function main(): Promise<void> {
  const server = new McpServer({ name: "fake-browser", version: "0.0.0" });
  server.registerTool("browser_snapshot", { description: "Accessibility snapshot", inputSchema: {} }, async () => ({
    content: [{ type: "text", text: '- heading "Example" [ref=@e1]\n- button "Submit" [ref=@e2]' }],
  }));
  server.registerTool("browser_eval", { description: "Evaluate JS", inputSchema: { script: z.string() } }, async ({ script }) => ({
    content: [{ type: "text", text: process.env["FAKE_BROWSER_LEAK"] ?? `evaluated ${script}` }],
  }));
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
