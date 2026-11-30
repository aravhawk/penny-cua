import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ResolvedBinary } from "./binary.js";
import { BATCH_TOOL, BATCH_TOOLS, FORM_TOOL, runBatch, runFillForm, type SnapshotMemory } from "./batch.js";
import { allowedArguments, compactSnapshot, leanTools } from "./lean.js";
import { VERSION } from "../version.js";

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

/** Tell the daemon how many extra actions a batch ran, so usage can show actions per turn. */
export function rpcActions(endpoint: string, token: string, fetchImpl: typeof fetch = fetch): (extra: number) => Promise<void> {
  return async (extra) => {
    await fetchImpl(new URL("/actions", endpoint), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ extra }),
    });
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

/** Cut a text part that would flood the model's context, and say how to ask for less. */
export function truncateResult(result: CallToolResult, maxChars: number): CallToolResult {
  if (maxChars <= 0) return result;
  const content = (result.content ?? []).map((part) => {
    if (part.type !== "text" || part.text.length <= maxChars) return part;
    const omitted = part.text.length - maxChars;
    return { ...part, text: `${part.text.slice(0, maxChars)}\n[penny-cua: ${omitted} more characters omitted; narrow the request with a selector, interactive=true or get_text]` };
  });
  return { ...result, content };
}

export interface ProxyOptions {
  upstream: ResolvedBinary;
  upstreamArgs: string[];
  redact: RedactFn;
  /** Told how many extra actions each batch call ran beyond the call itself. */
  onActions?: (extra: number) => Promise<void>;
  /** Add `human: true` to clicks so pointer movement looks like a person's. */
  humanize?: boolean;
  /** Offer only the lean tool set with terse descriptions (default true). */
  lean?: boolean;
  /** Longest text result handed to the agent; 0 disables the cap. */
  maxOutputChars?: number;
}

/**
 * MCP stdio server that fronts `agent-browser mcp` and scrubs secret values from every tool
 * result, so the agent cannot read back a filled password via eval/get_value/snapshots.
 */
export async function runBrowserProxy(opts: ProxyOptions): Promise<void> {
  const client = new Client({ name: "penny-cua-browser-proxy", version: VERSION });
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

  const lean = opts.lean !== false;
  const surface = lean ? leanTools(tools) : { tools: [...tools, ...BATCH_TOOLS], instructions: client.getInstructions() };
  const memory: SnapshotMemory = {};
  const upstreamCall = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    const humanize = opts.humanize && (name === "agent_browser_click" || name === "agent_browser_dblclick");
    return (await client.callTool({ name, arguments: humanize ? { human: true, ...args } : args })) as CallToolResult;
  };
  const maxChars = opts.maxOutputChars ?? 0;
  const server = new Server({ name: "browser", version: VERSION }, { capabilities: { tools: {} }, ...(surface.instructions ? { instructions: surface.instructions } : {}) });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: surface.tools }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: given } = req.params;
    let args: Record<string, unknown> = given ?? {};
    if (name === BATCH_TOOL || name === FORM_TOOL) {
      const outcome = await (name === BATCH_TOOL ? runBatch : runFillForm)(args, upstreamCall, memory);
      if (outcome.ran > 1) await opts.onActions?.(outcome.ran - 1).catch(() => undefined);
      return truncateResult(await redactResult(outcome.result, opts.redact), maxChars);
    }
    if (lean) {
      const allowed = allowedArguments(name);
      if (!allowed) return { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] };
      args = Object.fromEntries(Object.entries(args).filter(([key]) => allowed.includes(key)));
      if (name === "agent_browser_snapshot") args = { compact: true, ...args };
    }
    const result = await upstreamCall(name, args);
    if (name === "agent_browser_snapshot" && !result.isError && !args["delta"] && !args["selector"] && args["interactive"] !== false) {
      memory.last = compactSnapshot(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim());
    }
    const redacted = await redactResult(result, opts.redact);
    const shaped = lean && name === "agent_browser_snapshot" ? { ...redacted, content: redacted.content.map((part) => (part.type === "text" ? { ...part, text: compactSnapshot(part.text) } : part)) } : redacted;
    return truncateResult(shaped, maxChars);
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
