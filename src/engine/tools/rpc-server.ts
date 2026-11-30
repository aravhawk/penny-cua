import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type { Redactor, ToolDefinition, ToolResult } from "../../types.js";
import type { Logger } from "../../util/logger.js";
import { errorMessage } from "../../util/errors.js";
import { readJsonObject, sendJson as send } from "../../util/http.js";
import { sha256Hex } from "../../util/hash.js";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Tool description as served to the stdio relay (JSON Schema instead of zod). */
export interface RpcToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A helper model's answer, or capture: true to have the proxy put a screenshot in front of the agent's own model. */
export interface LookAnswer {
  text?: string;
  capture?: boolean;
}

interface Registration {
  taskId: string;
  tools: Map<string, ToolDefinition>;
  redactor: Redactor;
  onActions?: (extra: number) => void;
  onLook?: (reason: string, question: string) => Promise<LookAnswer | undefined>;
  onStuck?: (reason: string) => void;
}

/** Validation keywords the agent does not need to see; the daemon enforces them with zod on every call. */
const HIDDEN_KEYWORDS = new Set(["$schema", "minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum", "pattern", "propertyNames"]);

function slimSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(slimSchema);
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (HIDDEN_KEYWORDS.has(key) || (key === "additionalProperties" && value === false)) continue;
    out[key] = key === "properties" && typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, slimSchema(v)])) : slimSchema(value);
  }
  return out;
}

export function toolInfo(tool: ToolDefinition): RpcToolInfo {
  const schema = z.toJSONSchema(z.object(tool.input), { io: "input", unrepresentable: "any" });
  return { name: tool.name, description: tool.description, inputSchema: slimSchema(schema) as Record<string, unknown> };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Loopback-only HTTP server that exposes each running task's tools to the stdio relay
 * (`penny-cua tools-mcp`) and to the redacting browser proxy.
 *
 * Security: binds 127.0.0.1 on a random port, requires `Authorization: Bearer <token>` where every
 * task has its own random token (stored hashed), rejects requests carrying an Origin header or a
 * non-loopback Host (DNS rebinding), and redacts every tool result before it leaves the process.
 *
 * Routes: `GET /tools`, `POST /call {name, arguments}`, `POST /redact {text}`, `POST /actions {extra}`, `POST /look {reason, question}`, `POST /stuck {reason}`.
 */
export class ToolsRpcServer {
  private server: Server | undefined;
  private port = 0;
  private readonly byHash = new Map<string, Registration>();
  private readonly byTask = new Map<string, string>();

  constructor(private readonly logger: Logger) {}

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        this.logger.error("tools rpc handler failed", { error: errorMessage(err) });
        if (!res.headersSent) send(res, 500, { error: "internal error" });
      });
    });
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  get endpoint(): string {
    if (!this.server) throw new Error("tools rpc server not started");
    return `http://127.0.0.1:${this.port}`;
  }

  /** Create (or replace) the token for a task. Tools are attached later with {@link setTools}. */
  issueToken(taskId: string, redactor: Redactor): string {
    this.revoke(taskId);
    const token = randomBytes(24).toString("base64url");
    const hash = sha256Hex(token);
    this.byHash.set(hash, { taskId, tools: new Map(), redactor });
    this.byTask.set(taskId, hash);
    return token;
  }

  /** Called with the number of extra actions a browser batch call ran, so usage can show actions per turn. */
  setActionListener(taskId: string, listener: (extra: number) => void): void {
    const reg = this.registration(taskId);
    if (reg) reg.onActions = listener;
  }

  /** The daemon's side of the browser proxy's vision rules: answer a look, and hear that the agent is stuck. */
  setVisionHooks(taskId: string, hooks: { look: (reason: string, question: string) => Promise<LookAnswer | undefined>; stuck: (reason: string) => void }): void {
    const reg = this.registration(taskId);
    if (!reg) return;
    reg.onLook = hooks.look;
    reg.onStuck = hooks.stuck;
  }

  setTools(taskId: string, tools: ToolDefinition[]): void {
    const reg = this.registration(taskId);
    if (!reg) throw new Error(`no token issued for task ${taskId}`);
    reg.tools = new Map(tools.map((t) => [t.name, t]));
  }

  revoke(taskId: string): void {
    const hash = this.byTask.get(taskId);
    if (hash) this.byHash.delete(hash);
    this.byTask.delete(taskId);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.byHash.clear();
    this.byTask.clear();
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private registration(taskId: string): Registration | undefined {
    const hash = this.byTask.get(taskId);
    return hash ? this.byHash.get(hash) : undefined;
  }

  private authenticate(req: IncomingMessage): Registration | undefined {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer (.+)$/.exec(header);
    if (!match?.[1]) return undefined;
    return this.byHash.get(sha256Hex(match[1]));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").toLowerCase();
    if (req.headers.origin !== undefined || (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`)) {
      return send(res, 403, { error: "forbidden" });
    }
    const reg = this.authenticate(req);
    if (!reg) return send(res, 401, { error: "unauthorized" });
    const route = `${req.method} ${(req.url ?? "").split("?")[0]}`;

    if (route === "GET /tools") return send(res, 200, { tools: [...reg.tools.values()].map(toolInfo) });

    if (route === "POST /redact") {
      const body = await readJsonObject(req, MAX_BODY_BYTES);
      if (typeof body.text !== "string") return send(res, 400, { error: "text must be a string" });
      return send(res, 200, { text: reg.redactor.redact(body.text) });
    }

    if (route === "POST /actions") {
      const body = await readJsonObject(req, MAX_BODY_BYTES);
      if (typeof body.extra !== "number" || !Number.isFinite(body.extra)) return send(res, 400, { error: "extra must be a number" });
      reg.onActions?.(Math.min(Math.max(0, Math.trunc(body.extra)), 1000));
      return send(res, 200, { ok: true });
    }

    if (route === "POST /look") {
      const body = await readJsonObject(req, MAX_BODY_BYTES);
      if (typeof body.reason !== "string" || typeof body.question !== "string") return send(res, 400, { error: "reason and question must be strings" });
      return send(res, 200, (await reg.onLook?.(body.reason.slice(0, 80), body.question.slice(0, 600))) ?? {});
    }

    if (route === "POST /stuck") {
      const body = await readJsonObject(req, MAX_BODY_BYTES);
      if (typeof body.reason !== "string") return send(res, 400, { error: "reason must be a string" });
      reg.onStuck?.(body.reason.slice(0, 80));
      return send(res, 200, { ok: true });
    }

    if (route === "POST /call") {
      const body = await readJsonObject(req, MAX_BODY_BYTES);
      if (typeof body.name !== "string") return send(res, 400, { error: "name must be a string" });
      return send(res, 200, await this.call(reg, body.name, body.arguments));
    }

    return send(res, 404, { error: "not found" });
  }

  private async call(reg: Registration, name: string, rawArgs: unknown): Promise<ToolResult> {
    const tool = reg.tools.get(name);
    if (!tool) return errorResult(`Unknown tool "${name}". Available: ${[...reg.tools.keys()].join(", ")}`);
    const parsed = z.object(tool.input).safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");
      return errorResult(reg.redactor.redact(`Invalid arguments for ${name}: ${issues}`));
    }
    try {
      return reg.redactor.redactValue(await tool.handler(parsed.data as Record<string, unknown>));
    } catch (err) {
      this.logger.warn("tool handler threw", { task: reg.taskId, tool: name, error: reg.redactor.redact(errorMessage(err)) });
      return errorResult(reg.redactor.redact(`${name} failed: ${errorMessage(err)}`));
    }
  }
}
