/**
 * Scriptable fake ACP agent for tests. Run it as a child process:
 *   node --import <tsx> tests/helpers/mock-acp-agent.ts      (script in env PENNY_MOCK_SCRIPT, JSON)
 * or use {@link mockAgentConfig} to get a ready `agents.<name>` config entry.
 *
 * The script has one list of actions per `session/prompt` turn; when the turns run out the agent says
 * "done" and ends the turn. MCP tools handed to `session/new` are really connected over stdio, so
 * `{call: "penny.ask_human"}` exercises the real relay and daemon.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agent, methods, ndJsonStream, RequestError, type AgentContext, type McpServer, type StopReason } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export type MockAction =
  | { say: string }
  | { think: string }
  | { call: string; args?: Record<string, unknown>; title?: string }
  | { rpc: { path: string; body: Record<string, unknown> } }
  | { usage: { used: number; size?: number; cost?: number } }
  | { permission: { kind: string; title: string; locations?: string[] } }
  | { responseUsage: { inputTokens: number; outputTokens: number; cachedReadTokens?: number }; meta?: boolean }
  | { sleep: number }
  | { hang: true }
  | { crash: number }
  | { stop: StopReason }
  | { repeat: number; do: MockAction[] };

export interface MockScript {
  turns: MockAction[][];
  caps?: { loadSession?: boolean; resume?: boolean; auth?: "required" | "listed" | "none"; configModel?: boolean; models?: string[]; efforts?: string[] };
  /** JSON-lines file recording what the agent received (prompts, permission outcomes, model changes...). */
  logFile?: string;
}

export interface MockLogEntry {
  type: string;
  [key: string]: unknown;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_PATH = join(HERE, "mock-acp-agent.ts");

/** `--import` URL that lets plain node run the TypeScript helpers. */
export function tsxImportUrl(): string {
  const require = createRequire(import.meta.url);
  return pathToFileURL(join(dirname(require.resolve("tsx/package.json")), "dist", "esm", "index.mjs")).href;
}

/** An `agents.<name>` config entry that launches this mock with the given script. */
export function mockAgentConfig(script: MockScript, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    command: process.execPath,
    args: ["--import", tsxImportUrl(), MOCK_PATH],
    env: { PENNY_MOCK_SCRIPT: JSON.stringify(script) },
    modelSelect: "session-config",
    ...extra,
  };
}

export function readMockLog(file: string): MockLogEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MockLogEntry);
}

function loadScript(): MockScript {
  const raw = process.env["PENNY_MOCK_SCRIPT"];
  return raw ? (JSON.parse(raw) as MockScript) : { turns: [] };
}

async function main(): Promise<void> {
  const script = loadScript();
  const caps = script.caps ?? {};
  const log = (entry: MockLogEntry): void => {
    if (script.logFile) appendFileSync(script.logFile, JSON.stringify(entry) + "\n");
  };
  const mcpClients = new Map<string, Client>();
  let turn = 0;
  let authenticated = caps.auth !== "required";
  let cancel: AbortController | undefined;
  let sessionId = "";
  let currentModel = caps.models?.[0] ?? "default";
  let currentEffort = caps.efforts?.[0] ?? "default";
  let pennyRpc: { endpoint: string; token: string } | undefined;

  const connectMcp = async (servers: McpServer[]): Promise<void> => {
    for (const server of servers) {
      if (!("command" in server)) continue;
      const client = new Client({ name: "mock-agent", version: "0.0.0" });
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
      for (const e of server.env) env[e.name] = e.value;
      await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env, stderr: "ignore" }));
      mcpClients.set(server.name, client);
    }
    log({ type: "mcp", servers: [...mcpClients.keys()] });
  };

  const abortable = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("cancelled"));
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      promise.then(resolve, reject);
    });

  const effortOption = (): unknown[] => (caps.efforts ? [{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: currentEffort, options: caps.efforts.map((value) => ({ value, name: value })) }] : []);

  const configOptions = (): unknown[] => [
    ...effortOption(),
    ...(caps.models
      ? [{ id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel, options: caps.models.map((value) => ({ value, name: value })) }]
      : caps.configModel
      ? [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "mock-fast", name: "Fast" }] }]
      : []),
  ];

  const runAction = async (action: MockAction, client: AgentContext, signal: AbortSignal, meta: { usage?: Record<string, unknown>; metaOnly?: boolean }): Promise<StopReason | undefined> => {
    const update = (u: Record<string, unknown>): Promise<void> => client.notify(methods.client.session.update, { sessionId, update: u as never });
    if ("rpc" in action) {
      if (!pennyRpc) return undefined;
      const res = await fetch(new URL(action.rpc.path, pennyRpc.endpoint), { method: "POST", headers: { authorization: `Bearer ${pennyRpc.token}`, "content-type": "application/json" }, body: JSON.stringify(action.rpc.body) });
      log({ type: "rpc", path: action.rpc.path, status: res.status, body: await res.text() });
    } else if ("say" in action) await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: action.say } });
    else if ("think" in action) await update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: action.think } });
    else if ("usage" in action) {
      const { used, size, cost } = action.usage;
      await update({ sessionUpdate: "usage_update", used, size: size ?? 100000, ...(cost !== undefined ? { cost: { amount: cost, currency: "USD" } } : {}) });
    } else if ("permission" in action) {
      const p = action.permission;
      const res = (await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId: `perm-${Date.now()}`, title: p.title, kind: p.kind as never, ...(p.locations ? { locations: p.locations.map((path) => ({ path })) } : {}) },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      })) as { outcome: unknown };
      log({ type: "permission", title: p.title, kind: p.kind, outcome: res.outcome });
    } else if ("responseUsage" in action) {
      meta.usage = action.responseUsage;
      meta.metaOnly = action.meta === true;
    } else if ("sleep" in action) await abortable(new Promise((r) => setTimeout(r, action.sleep)), signal);
    else if ("hang" in action) await abortable(new Promise(() => undefined), signal);
    else if ("crash" in action) process.exit(action.crash);
    else if ("stop" in action) return action.stop;
    else if ("repeat" in action) {
      for (let i = 0; i < action.repeat; i++) {
        for (const inner of action.do) {
          const stop = await runAction(inner, client, signal, meta);
          if (stop) return stop;
        }
      }
    } else {
      const [server, tool] = action.call.split(".") as [string, string];
      const mcp = mcpClients.get(server ?? "");
      const toolCallId = `call-${Math.random().toString(36).slice(2, 10)}`;
      const title = action.title ?? `${server}: ${tool}`;
      await update({ sessionUpdate: "tool_call", toolCallId, title, kind: "other", status: "pending" });
      if (!mcp) {
        await update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
        log({ type: "toolResult", call: action.call, error: "no such server" });
        return undefined;
      }
      await update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      const result = await mcp.callTool({ name: tool, arguments: action.args ?? {} }, undefined, { signal, timeout: 3_600_000 });
      const text = (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
      log({ type: "toolResult", call: action.call, isError: result.isError === true, text });
      await update({ sessionUpdate: "tool_call_update", toolCallId, status: result.isError ? "failed" : "completed" });
    }
    return undefined;
  };

  const app = agent({ name: "mock-acp-agent" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: caps.loadSession === true,
        mcpCapabilities: {},
        ...(caps.resume ? { sessionCapabilities: { resume: {} } } : {}),
      },
      authMethods: caps.auth && caps.auth !== "none" ? [{ id: "mock-key", name: "Mock key" }] : [],
      agentInfo: { name: "mock-acp-agent", version: "0.0.0" },
    }))
    .onRequest(methods.agent.authenticate, ({ params }) => {
      log({ type: "authenticate", methodId: params.methodId });
      authenticated = true;
      return {};
    })
    .onRequest(methods.agent.session.new, async ({ params }) => {
      if (!authenticated) throw RequestError.authRequired();
      sessionId = `mock-session-${Math.random().toString(36).slice(2, 8)}`;
      log({ type: "session/new", cwd: params.cwd, servers: params.mcpServers.map((s) => s.name) });
      const penny = params.mcpServers.find((s) => s.name === "penny");
      if (penny && "env" in penny) pennyRpc = { endpoint: penny.env.find((e) => e.name === "PENNY_TOOLS_ENDPOINT")?.value ?? "", token: penny.env.find((e) => e.name === "PENNY_TOOLS_TOKEN")?.value ?? "" };
      await connectMcp(params.mcpServers);
      return { sessionId, configOptions: configOptions() as never };
    })
    .onRequest(methods.agent.session.load, async ({ params, client }) => {
      sessionId = params.sessionId;
      log({ type: "session/load", sessionId, cwd: params.cwd });
      await connectMcp(params.mcpServers);
      await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed history" } } });
      return {};
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      sessionId = params.sessionId;
      log({ type: "session/resume", sessionId, cwd: params.cwd });
      await connectMcp(params.mcpServers ?? []);
      return {};
    })
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      const value = (params as { value?: unknown }).value;
      log({ type: "setConfigOption", configId: params.configId, value });
      if (params.configId === "effort") {
        if (typeof value !== "string" || !caps.efforts?.includes(value)) throw new RequestError(-32602, `Unknown effort: ${String(value)}`);
        currentEffort = value;
      } else if (caps.models) {
        if (typeof value !== "string" || !caps.models.includes(value)) throw new RequestError(-32602, `Unknown model: ${String(value)}`);
        currentModel = value;
      }
      return { configOptions: configOptions() as never };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      log({ type: "prompt", turn, text, model: currentModel, effort: currentEffort, images: params.prompt.filter((b) => b.type === "image").length });
      cancel = new AbortController();
      const actions = script.turns[turn] ?? [{ say: "done" }];
      turn += 1;
      const meta: { usage?: Record<string, unknown>; metaOnly?: boolean } = {};
      let stopReason: StopReason = "end_turn";
      try {
        for (const action of actions) {
          const stop = await runAction(action, client, cancel.signal, meta);
          if (stop) {
            stopReason = stop;
            break;
          }
        }
      } catch (err) {
        if (cancel.signal.aborted) stopReason = "cancelled";
        else throw err;
      }
      log({ type: "turnEnd", stopReason });
      return {
        stopReason,
        ...(meta.usage && !meta.metaOnly ? { usage: meta.usage } : {}),
        ...(meta.usage && meta.metaOnly ? { _meta: { usage: meta.usage } } : {}),
      };
    })
    .onNotification(methods.agent.session.cancel, () => {
      log({ type: "cancel" });
      cancel?.abort();
    });

  const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await connection.closed;
  for (const client of mcpClients.values()) await client.close().catch(() => undefined);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
