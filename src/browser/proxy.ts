import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ResolvedBinary } from "./binary.js";
import { captureAnnotated, type Shot } from "../vision/capture.js";
import { PageWatch, type Hint } from "../vision/watch.js";
import type { StuckReason } from "../vision/triggers.js";
import { BATCH_TOOL, BATCH_TOOLS, describeChange, FORM_TOOL, pageUrl, runBatch, runFillForm, type SnapshotMemory, type UpstreamCall } from "./batch.js";
import { NavigationGuard } from "./domains.js";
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

async function rpcPost(endpoint: string, token: string, path: string, body: unknown, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(new URL(path, endpoint), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} RPC failed: ${res.status}`);
  return res.json();
}

/** Tell the daemon how many extra actions a batch ran, so usage can show actions per turn. */
export function rpcActions(endpoint: string, token: string, fetchImpl: typeof fetch = fetch): (extra: number) => Promise<void> {
  return async (extra) => void (await rpcPost(endpoint, token, "/actions", { extra }, fetchImpl));
}

/** The vision rules' calls into the daemon, which counts looks, may ask a helper model and owns the model switch. */
export interface VisionRpc {
  taskIsVisual: boolean;
  /** Longest side of a low-detail screenshot. */
  lowPx: number;
  /** A helper model's answer, or capture: true when the agent's own model should get the screenshot, or nothing when the daemon declines. */
  ask(reason: string, question: string): Promise<{ text?: string; capture?: boolean } | undefined>;
  stuck(reason: StuckReason): Promise<void>;
}

export function rpcVision(endpoint: string, token: string, taskIsVisual: boolean, lowPx: number, fetchImpl: typeof fetch = fetch): VisionRpc {
  return {
    taskIsVisual,
    lowPx,
    ask: async (reason, question) => (await rpcPost(endpoint, token, "/look", { reason, question }, fetchImpl)) as { text?: string; capture?: boolean },
    stuck: async (reason) => void (await rpcPost(endpoint, token, "/stuck", { reason }, fetchImpl)),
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
  /** Vision rules: look on a trigger, escalate when stuck. Omit to run without them. */
  vision?: VisionRpc;
  /** Add `human: true` to clicks so pointer movement looks like a person's. */
  humanize?: boolean;
  /** Offer only the lean tool set with terse descriptions (default true). */
  lean?: boolean;
  /** Longest text result handed to the agent; 0 disables the cap. */
  maxOutputChars?: number;
  /** The task's allowlist (normalized hosts), or undefined for none. A list, even an empty one, is enforced. */
  allowedDomains?: readonly string[];
}

/**
 * Under an allowlist, the only tools and arguments the agent may use, in either tool set. Everything else is
 * refused or dropped: `session`, `relaunch`, `extraArgs`, `headed`, `restore`, `capture`, `allowedDomains`,
 * `webgpu`/`webmcp`, screenshot paths and `close {all}` would reach another browser session or its saved state,
 * relaunch the browser, or change the policy, and the flow tools fetch over HTTP outside the page the guard
 * checks.
 */
const GUARDED_ARGUMENTS: Record<string, readonly string[]> = {
  agent_browser_open: ["url", "timeoutMs"],
  agent_browser_read: ["url", "filter", "llms", "outline", "raw", "readTimeoutMs", "requireMd", "timeoutMs"],
  agent_browser_snapshot: ["compact", "delta", "depth", "full", "includeUrls", "interactive", "selector"],
  agent_browser_click: ["button", "human", "modifiers", "newTab", "selector"],
  agent_browser_dblclick: ["selector", "human"],
  agent_browser_fill: ["selector", "text"],
  agent_browser_type: ["clear", "delayMs", "selector", "text"],
  agent_browser_press: ["key"],
  agent_browser_check: ["selector"],
  agent_browser_uncheck: ["selector"],
  agent_browser_select: ["by", "selector", "values"],
  agent_browser_scroll: ["amount", "direction", "selector"],
  agent_browser_wait_ms: ["ms", "timeoutMs"],
  agent_browser_wait_for_selector: ["selector", "state", "timeoutMs", "waitTimeoutMs"],
  agent_browser_wait_for_text: ["text", "timeoutMs", "waitTimeoutMs"],
  agent_browser_wait_for_load: ["state", "timeoutMs", "waitTimeoutMs"],
  agent_browser_screenshot: ["annotate", "format", "fullPage", "ifChanged", "quality", "selector", "threshold"],
  agent_browser_get_text: ["selector"],
  agent_browser_get_url: [],
  agent_browser_get_title: [],
  agent_browser_eval: ["script", "timeoutMs"],
  agent_browser_close: [],
  agent_browser_back: ["timeoutMs"],
  agent_browser_forward: ["timeoutMs"],
  agent_browser_reload: ["timeoutMs"],
  agent_browser_tab_new: ["url", "label", "timeoutMs"],
  agent_browser_tab_list: [],
  agent_browser_tab_switch: ["tab"],
  agent_browser_tab_close: ["tab"],
  [BATCH_TOOL]: ["actions"],
  [FORM_TOOL]: ["fields", "submit"],
};

/** `call` behind `guard` (see {@link NavigationGuard}); `call` itself when the task has no allowlist. */
export function guardedCall(call: UpstreamCall, guard: NavigationGuard): UpstreamCall {
  if (!guard.active) return call;
  return (name, args) => guard.run(name, args, () => call(name, args));
}

export type HandlerOptions = Pick<ProxyOptions, "redact" | "onActions" | "vision" | "lean" | "maxOutputChars" | "allowedDomains">;

/**
 * The proxy's tools/call handler: allowedDomains guard, batches and forms, lean argument filtering, redaction,
 * snapshot diffs, vision hints and output caps, in front of `rawCall` (one agent-browser tool call).
 */
export function createCallHandler(opts: HandlerOptions, rawCall: UpstreamCall): (name: string, given: Record<string, unknown> | undefined) => Promise<CallToolResult> {
  const lean = opts.lean !== false;
  const memory: SnapshotMemory = {};
  const guard = new NavigationGuard(opts.allowedDomains, rawCall);
  const upstreamCall = guardedCall(rawCall, guard);
  const maxChars = opts.maxOutputChars ?? 0;
  const vision = opts.vision;
  const watch = vision
    ? new PageWatch({
        taskIsVisual: vision.taskIsVisual,
        stuck: vision.stuck,
        look: async (reason, question, detail) => {
          const got = await vision.ask(reason, question);
          if (got?.text) return { answer: got.text };
          if (!got?.capture) return undefined;
          const shot = await captureAnnotated(upstreamCall, { detail, lowPx: vision.lowPx, ...(memory.last !== undefined ? { snapshot: memory.last } : {}) });
          return { shot: { ...shot, legend: await opts.redact(shot.legend) } };
        },
      })
    : undefined;
  const withHint = (result: CallToolResult, hint: Hint | undefined): CallToolResult => {
    if (!hint) return result;
    const shot: Shot | undefined = hint.shot;
    const content: CallToolResult["content"] = [...result.content, { type: "text", text: hint.text }];
    if (shot) content.push({ type: "image", data: shot.data, mimeType: shot.mimeType }, { type: "text", text: shot.legend });
    return { ...result, content };
  };
  const textOf = (result: CallToolResult): string => result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
  return async (name, given) => {
    let args: Record<string, unknown> = given ?? {};
    // Under an allowlist the agent may only drive this task's own browser session, through the tools and
    // arguments the guard understands: in the full tool set every tool takes `session`, and some take
    // `restore`, `all` or similar, which would reach another browser or bypass the page check.
    if (guard.active) {
      const permitted = GUARDED_ARGUMENTS[name];
      if (!permitted) return { isError: true, content: [{ type: "text", text: `${name} is not available while this task has allowedDomains` }] };
      args = Object.fromEntries(Object.entries(args).filter(([key]) => permitted.includes(key)));
    }
    // Checked whole before anything runs: a batch whose later step opens a disallowed site must not run its earlier steps.
    const refused = guard.check(name, args);
    if (refused) return redactResult(refused, opts.redact);
    if (name === BATCH_TOOL || name === FORM_TOOL) {
      let refusal: Hint | undefined;
      const outcome = await (name === BATCH_TOOL ? runBatch : runFillForm)(args, upstreamCall, memory, {
        beforeClick: async (ref) => {
          refusal = await watch?.beforeClick(ref, memory.last);
          return refusal?.text;
        },
      });
      if (outcome.ran > 1) await opts.onActions?.(outcome.ran - 1).catch(() => undefined);
      const batched = truncateResult(await redactResult(outcome.result, opts.redact), maxChars);
      return refusal?.shot ? withHint(batched, { text: "", shot: refusal.shot }) : batched;
    }
    if (lean) {
      const allowed = allowedArguments(name);
      if (!allowed) return { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] };
      args = Object.fromEntries(Object.entries(args).filter(([key]) => allowed.includes(key)));
      if (name === "agent_browser_snapshot") args = { compact: true, ...args };
    }
    if (name === "agent_browser_click" && typeof args["selector"] === "string") {
      const refusal = await watch?.beforeClick(args["selector"], memory.last);
      if (refusal) return withHint({ isError: true, content: [] }, refusal);
    }
    let result = await upstreamCall(name, args);
    if (name === "agent_browser_eval" && typeof args["script"] === "string" && result.isError && /illegal return|await is only valid/i.test(textOf(result))) {
      result = await upstreamCall(name, { ...args, script: `(async () => {\n${args["script"]}\n})()` });
    }
    const redacted = await redactResult(result, opts.redact);
    const isPageSnapshot = name === "agent_browser_snapshot" && !redacted.isError && !args["delta"] && !args["selector"] && args["interactive"] !== false;
    let shaped = redacted;
    let page: string | undefined;
    if (isPageSnapshot) {
      page = compactSnapshot(textOf(redacted));
      const url = await pageUrl(upstreamCall);
      const shown = memory.last !== undefined && memory.url === url ? describeChange(memory.last, page) : page;
      memory.last = page;
      memory.url = url;
      shaped = { ...redacted, content: [{ type: "text", text: shown }] };
    } else if (lean && name === "agent_browser_snapshot") {
      shaped = { ...redacted, content: redacted.content.map((part) => (part.type === "text" ? { ...part, text: compactSnapshot(part.text) } : part)) };
    }
    const hint = await watch?.after(name, args, redacted, page ?? memory.last);
    const out = truncateResult(shaped, maxChars);
    return withHint(out, hint);
  };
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

  const surface = opts.lean !== false ? leanTools(tools) : { tools: [...tools, ...BATCH_TOOLS], instructions: client.getInstructions() };
  const rawCall = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    const humanize = opts.humanize && (name === "agent_browser_click" || name === "agent_browser_dblclick");
    return (await client.callTool({ name, arguments: humanize ? { human: true, ...args } : args })) as CallToolResult;
  };
  const handle = createCallHandler(opts, rawCall);
  const server = new Server({ name: "browser", version: VERSION }, { capabilities: { tools: {} }, ...(surface.instructions ? { instructions: surface.instructions } : {}) });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: surface.tools }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => handle(req.params.name, req.params.arguments));
  const stdio = new StdioServerTransport();
  const shutdown = async () => {
    await client.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on("close", () => void shutdown());
  transport.onclose = () => process.exit(0);
  await server.connect(stdio);
}
