import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  RequestError,
  type AgentCapabilities,
  type AuthMethod,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type McpServer,
  type PromptResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
} from "@agentclientprotocol/sdk";
import type { McpServerSpec } from "../../types.js";
import type { Logger } from "../../util/logger.js";
import { errorMessage, PennyError } from "../../util/errors.js";
import { buildAgentEnv } from "./env.js";
import { decidePermission, type PermissionContext, type PermissionDecision } from "./permissions.js";
import type { ResolvedAgent } from "./presets.js";
import { VERSION } from "../../version.js";

const INIT_TIMEOUT_MS = 90_000;
const STDERR_TAIL_BYTES = 4096;
const CLIENT_INFO = { name: "penny-cua", title: "penny-cua", version: VERSION };

export class AgentProcessError extends PennyError {
  constructor(message: string) {
    super(message, "agent_process", 502);
  }
}

export interface AcpConnectionOptions {
  agent: ResolvedAgent;
  /** Working directory of the agent process. */
  cwd: string;
  model?: string;
  logger: Logger;
  redact: (text: string) => string;
  permission: PermissionContext;
  onUpdate: (update: SessionUpdate) => void;
  onPermission?: (decision: PermissionDecision, title: string) => void;
  /** Stop waiting for initialize before the caller has a connection it can close. */
  initializeSignal?: AbortSignal;
  /** Delay between SIGTERM and SIGKILL when closing. */
  killGraceMs?: number;
}

export type SessionMode = "new" | "resumed" | "loaded";

export interface PromptOutcome {
  stopReason: StopReason;
  response: PromptResponse;
}

function toAcpMcpServers(specs: readonly McpServerSpec[]): McpServer[] {
  return specs.map((s) => ({
    name: s.name,
    command: s.command,
    args: s.args,
    env: Object.entries(s.env).map(([name, value]) => ({ name, value })),
  }));
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AgentProcessError(`timed out after ${Math.round(ms / 1000)}s waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function flattenSelectValues(option: SessionConfigOption): string[] {
  if (option.type !== "select") return [];
  const out: string[] = [];
  for (const entry of option.options as Array<{ value?: string; options?: Array<{ value: string }> }>) {
    if (entry.options) out.push(...entry.options.map((o) => o.value));
    else if (entry.value !== undefined) out.push(entry.value);
  }
  return out;
}

/**
 * One ACP agent child process plus its JSON-RPC connection, speaking stable ACP v1 over stdio.
 * The client advertises no filesystem or terminal capabilities: the agent works through MCP tools only.
 */
export class AcpConnection {
  private sessionIdValue: string | undefined;
  private suppressUpdates = false;
  /** The model this connection last selected in the current session; the options a session starts with go stale once it switches. */
  private selected: { session: string; model: string } | undefined;
  private effortNow: { session: string; value: string } | undefined;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  private closing = false;
  private readonly exitedPromise: Promise<void>;

  private constructor(
    private readonly child: ChildProcess,
    private readonly conn: ClientConnection,
    readonly initialize: InitializeResponse,
    private readonly opts: AcpConnectionOptions,
    exited: Promise<void>,
    private readonly authState: { done: boolean },
    private readonly diag: { stderrTail: string },
  ) {
    this.exitedPromise = exited;
  }

  static async open(opts: AcpConnectionOptions): Promise<AcpConnection> {
    const { agent, logger } = opts;
    const env = buildAgentEnv(agent.env);
    const args = [...agent.args];
    const select = agent.modelSelect;
    if (opts.model && select.startsWith("env:")) env[select.slice(4)] = opts.model;
    if (opts.model && select.startsWith("arg:")) args.push(select.slice(4), opts.model);

    const child = spawn(agent.command, args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    const spawnFailure = new Promise<never>((_, reject) => {
      child.once("error", (err: NodeJS.ErrnoException) => {
        const hint = err.code === "ENOENT" ? ` (is "${agent.command}" installed and on PATH?)` : "";
        reject(new AgentProcessError(`failed to start agent "${agent.name}": ${err.message}${hint}`));
      });
    });
    spawnFailure.catch(() => undefined);
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));

    let instance: AcpConnection | undefined;
    const authState = { done: false };
    const diag = { stderrTail: "" };
    const app = client({ name: "penny-cua" })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const decision = decidePermission(opts.permission, params);
        const title = params.toolCall.title ?? params.toolCall.name ?? "tool";
        opts.onPermission?.(decision, title);
        return decision.response;
      })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (instance?.suppressUpdates) return;
        const current = instance?.sessionIdValue;
        if (current !== undefined && params.sessionId !== current) return;
        opts.onUpdate(params.update);
      });

    if (!child.stdin || !child.stdout || !child.stderr) throw new AgentProcessError("agent stdio unavailable");
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on("error", () => undefined);
    const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    const conn = app.connect(stream);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      diag.stderrTail = (diag.stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
      for (const line of chunk.split("\n")) if (line.trim()) logger.debug("agent stderr", { line: opts.redact(line.slice(0, 500)) });
    });
    child.once("exit", (code, signal) => {
      if (instance) instance.exitInfo = { code, signal };
      conn.close(new AgentProcessError(`agent "${agent.name}" exited (code ${code ?? "null"}, signal ${signal ?? "none"})`));
    });

    try {
      const initRequest: Promise<InitializeResponse> = conn.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: CLIENT_INFO,
        },
        { cancellationSignal: opts.initializeSignal, stopWaitingOnCancel: true },
      );
      const init = await withTimeout(Promise.race([spawnFailure, initRequest]), INIT_TIMEOUT_MS, "agent initialize");
      instance = new AcpConnection(child, conn, init, opts, exited, authState, diag);
      return instance;
    } catch (err) {
      conn.close();
      await killTree(child, exited, 500);
      const tail = opts.redact(diag.stderrTail.trim().slice(-400));
      throw new AgentProcessError(`could not start agent "${agent.name}": ${errorMessage(err)}${tail ? ` — ${tail}` : ""}`);
    }
  }

  get capabilities(): AgentCapabilities {
    return this.initialize.agentCapabilities ?? {};
  }

  get sessionId(): string | undefined {
    return this.sessionIdValue;
  }

  /** Last bytes the agent wrote to stderr (redacted), for error messages. */
  get stderr(): string {
    return this.opts.redact(this.diag.stderrTail.trim());
  }

  get exited(): Promise<void> {
    return this.exitedPromise;
  }

  /**
   * Start a session. With `resume`, tries session/resume (no history replay), then session/load,
   * and falls back to a fresh session when the agent cannot restore it.
   */
  async startSession(params: {
    mcpServers: McpServerSpec[];
    cwd: string;
    resume?: { sessionId: string; cwd: string };
  }): Promise<{ sessionId: string; mode: SessionMode; configOptions: SessionConfigOption[] }> {
    const mcpServers = toAcpMcpServers(params.mcpServers);
    const { agent, logger } = this.opts;
    await this.authenticateIfConfigured();

    if (params.resume) {
      const { sessionId, cwd } = params.resume;
      const caps = this.capabilities;
      const canResume = Boolean(caps.sessionCapabilities?.resume);
      const canLoad = agent.supportsLoadSession ?? caps.loadSession ?? false;
      try {
        if (canResume) {
          const res = await this.withAuthRetry(() => this.conn.agent.request(methods.agent.session.resume, { sessionId, cwd, mcpServers }));
          this.sessionIdValue = sessionId;
          return { sessionId, mode: "resumed", configOptions: res.configOptions ?? [] };
        }
        if (canLoad) {
          this.sessionIdValue = sessionId;
          this.suppressUpdates = true;
          try {
            const res = await this.withAuthRetry(() => this.conn.agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers }));
            return { sessionId, mode: "loaded", configOptions: res.configOptions ?? [] };
          } finally {
            this.suppressUpdates = false;
          }
        }
      } catch (err) {
        this.sessionIdValue = undefined;
        logger.warn("could not restore ACP session, starting a fresh one", { error: errorMessage(err) });
      }
    }

    const res = await this.withAuthRetry(() => this.conn.agent.request(methods.agent.session.new, { cwd: params.cwd, mcpServers }));
    this.sessionIdValue = res.sessionId;
    return { sessionId: res.sessionId, mode: "new", configOptions: res.configOptions ?? [] };
  }

  /** Apply a model per `AgentConfig.modelSelect` ("session-config"; env/arg are applied at spawn). */
  async applyModel(model: string | undefined, configOptions: SessionConfigOption[]): Promise<void> {
    const { agent, logger } = this.opts;
    const sessionId = this.requireSession();
    if (!model || agent.modelSelect !== "session-config") return;
    const option = configOptions.find((o) => o.category === "model" || o.id === "model");
    try {
      if (option) {
        const current = this.selected?.session === sessionId ? this.selected.model : option.type === "select" ? option.currentValue : undefined;
        if (current === model) return;
        const values = flattenSelectValues(option);
        const value = values.find((v) => v === model) ?? values.find((v) => v.toLowerCase() === model.toLowerCase()) ?? model;
        const res = await this.conn.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: option.id, value });
        const now = res.configOptions?.find((o) => o.id === option.id);
        if (now?.type === "select" && now.currentValue !== value) throw new Error(`the agent kept using ${String(now.currentValue)}`);
        this.selected = { session: sessionId, model };
        return;
      }
      if (this.selected?.session === sessionId && this.selected.model === model) return;
      await this.conn.agent.request("session/set_model", { sessionId, modelId: model });
      this.selected = { session: sessionId, model };
    } catch (err) {
      logger.warn("could not select model", { model, error: errorMessage(err) });
      throw new AgentProcessError(`could not select model "${model}" on agent "${agent.name}": ${errorMessage(err)}. A pinned model is never replaced by the agent's default; set agents.${agent.name}.model to one the agent offers (command-code: cmd --list-models).`);
    }
  }

  /**
   * Set the session's reasoning effort (the agent's "effort" config option). Returns the effort it replaced,
   * or undefined when the agent has no such option, does not offer the value, or already runs at it.
   */
  async applyEffort(effort: string, configOptions: SessionConfigOption[]): Promise<string | undefined> {
    const sessionId = this.requireSession();
    const option = configOptions.find((o) => o.id === "effort" || o.category === "thought_level");
    if (!option || option.type !== "select") return undefined;
    const current = this.effortNow?.session === sessionId ? this.effortNow.value : option.currentValue;
    if (current === effort || !flattenSelectValues(option).includes(effort)) return undefined;
    try {
      await this.conn.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: option.id, value: effort });
    } catch (err) {
      this.opts.logger.warn("could not set reasoning effort", { effort, error: errorMessage(err) });
      return undefined;
    }
    this.effortNow = { session: sessionId, value: effort };
    return current;
  }

  async prompt(text: string, images: readonly Buffer[] = []): Promise<PromptOutcome> {
    const sessionId = this.requireSession();
    try {
      const blocks: ContentBlock[] = [...images.map((png): ContentBlock => ({ type: "image", data: png.toString("base64"), mimeType: "image/png" })), { type: "text", text }];
      const response = await this.conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: blocks });
      return { stopReason: response.stopReason, response };
    } catch (err) {
      if (this.closing) throw err;
      const tail = this.stderr;
      throw new AgentProcessError(`agent "${this.opts.agent.name}" failed during prompt: ${errorMessage(err)}${tail ? ` — ${tail.slice(-400)}` : ""}`);
    }
  }

  async cancel(): Promise<void> {
    if (!this.sessionIdValue || this.exitInfo) return;
    try {
      await this.conn.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionIdValue });
    } catch (err) {
      this.opts.logger.debug("session/cancel failed", { error: errorMessage(err) });
    }
  }

  /** Close the session when supported, end the connection and stop the process group (SIGTERM, then SIGKILL). */
  async close(): Promise<void> {
    if (this.closing) return this.exitedPromise;
    this.closing = true;
    const sessionId = this.sessionIdValue;
    if (sessionId && this.capabilities.sessionCapabilities?.close && !this.exitInfo) {
      await withTimeout(this.conn.agent.request(methods.agent.session.close, { sessionId }), 1500, "session/close").catch(() => undefined);
    }
    this.conn.close();
    this.child.stdin?.end();
    await killTree(this.child, this.exitedPromise, this.opts.killGraceMs ?? 4000);
  }

  private requireSession(): string {
    if (!this.sessionIdValue) throw new AgentProcessError("no ACP session started");
    return this.sessionIdValue;
  }

  private async authenticateIfConfigured(): Promise<void> {
    const configured = this.opts.agent.authMethod;
    if (!configured || this.authState.done) return;
    await this.conn.agent.request(methods.agent.authenticate, { methodId: configured });
    this.authState.done = true;
  }

  private async withAuthRetry<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      const authRequired = err instanceof RequestError && (err.code === -32000 || /auth/i.test(err.message));
      if (!authRequired || this.authState.done) throw err;
      const method = pickAuthMethod(this.initialize.authMethods ?? []);
      if (!method) throw new AgentProcessError(`agent "${this.opts.agent.name}" requires authentication but offers no non-interactive method; run its login command once`);
      this.opts.logger.info("authenticating ACP agent", { method: method.id });
      await this.conn.agent.request(methods.agent.authenticate, { methodId: method.id });
      this.authState.done = true;
      return op();
    }
  }
}

function pickAuthMethod(methods_: readonly AuthMethod[]): AuthMethod | undefined {
  return methods_.find((m) => !("type" in m) || m.type !== "terminal");
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      return;
    }
  }
}

async function killTree(child: ChildProcess, exited: Promise<void>, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    signalGroup(child, "SIGKILL");
    return;
  }
  signalGroup(child, "SIGTERM");
  const done = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), graceMs))]);
  if (done) {
    signalGroup(child, "SIGKILL");
    return;
  }
  signalGroup(child, "SIGKILL");
  await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 1500))]);
}
