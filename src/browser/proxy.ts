import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ResolvedBinary } from "./binary.js";

export type RedactFn = (text: string) => Promise<string>;

/** Redact via the daemon's per-task RPC (the daemon holds the unlocked vault and the Redactor). */
export function rpcRedactor(endpoint: string, token: string, fetchImpl: typeof fetch = fetch): RedactFn {
  return async (text) => {
    if (!text) return text;
    const res = await fetchImpl(new URL("/redact", endpoint), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error(`redact RPC failed: ${res.status}`);
    return ((await res.json()) as { text: string }).text;
  };
}

/** Deep-redact every text part of a tool result and any text inside structured content. Fails closed. */
export async function redactResult(result: CallToolResult, redact: RedactFn): Promise<CallToolResult> {
  try {
    const content = await Promise.all(
      (result.content ?? []).map(async (part) => (part.type === "text" ? { ...part, text: await redact(part.text) } : part)),
    );
    const out: CallToolResult = { ...result, content };
    if (result.structuredContent) {
      out.structuredContent = JSON.parse(await redact(JSON.stringify(result.structuredContent))) as Record<string, unknown>;
    }
    return out;
  } catch {
    return { isError: true, content: [{ type: "text", text: "penny-cua: output withheld because redaction was unavailable" }] };
  }
}

export interface ProxyOptions {
  upstream: ResolvedBinary;
  upstreamArgs: string[];
  redact: RedactFn;
  /** Add `human: true` to clicks so pointer movement looks like a person's. */
  humanize?: boolean;
}

/**
 * MCP stdio server that fronts `agent-browser mcp` and scrubs secret values from every tool
 * result, so the agent cannot read back a filled password via eval/get_value/snapshots.
 */
export async function runBrowserProxy(opts: ProxyOptions): Promise<void> {
  const client = new Client({ name: "penny-cua-browser-proxy", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: opts.upstream.command,
    args: [...opts.upstream.args, ...opts.upstreamArgs],
    env: process.env as Record<string, string>,
    stderr: "inherit",
  });
  await client.connect(transport);
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);

  const server = new Server({ name: "browser", version: "0.1.0" }, { capabilities: { tools: {} }, instructions: client.getInstructions() });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    const humanize = opts.humanize && (name === "agent_browser_click" || name === "agent_browser_dblclick");
    const result = (await client.callTool({ name, arguments: humanize ? { human: true, ...args } : args })) as CallToolResult;
    return redactResult(result, opts.redact);
  });
  const stdio = new StdioServerTransport();
  const shutdown = async () => {
    await client.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on("close", () => void shutdown());
  transport.onclose = () => process.exit(0);
  await server.connect(stdio);
}
