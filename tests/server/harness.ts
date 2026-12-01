import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { configSchema, type Config, type ConfigInput } from "../../src/config/schema.js";
import { paths, type Paths } from "../../src/config/paths.js";
import { createLogger, type Logger } from "../../src/util/logger.js";
import { NotFoundError } from "../../src/util/errors.js";
import { newId } from "../../src/util/ids.js";
import { EMPTY_USAGE, isTerminal } from "../../src/types.js";
import type { Answer, ArtifactRef, Engine, Question, SecretInput, SecretPreview, SecretKind, Task, TaskEvent, TaskEventBody, TaskFilter, TaskResult, TaskSpec, Vault } from "../../src/types.js";
import { TokenStore, type Scope } from "../../src/server/auth/tokens.js";
import { AuditLog } from "../../src/server/auth/audit.js";
import { startServer, type RunningServer } from "../../src/server/http.js";

/** In-memory Engine for server tests. */
export class FakeEngine implements Engine {
  tasks = new Map<string, Task>();
  artifacts = new Map<string, { ref: ArtifactRef; bytes: Buffer }>();
  events_ = new Map<string, TaskEvent[]>();
  messages: Array<{ id: string; text: string; clientId?: string }> = [];
  hangStart = false;
  private waiters = new Set<() => void>();

  async startTask(spec: TaskSpec, ctx?: { clientId?: string }): Promise<Task> {
    if (this.hangStart) await new Promise(() => undefined);
    const task: Task = { id: newId("task"), spec, status: "running", agent: "fake", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE }, clientId: ctx?.clientId };
    this.tasks.set(task.id, task);
    this.events_.set(task.id, []);
    return task;
  }

  async getTask(id: string): Promise<Task | undefined> {
    return this.tasks.get(id);
  }

  private satisfied(task: Task, until: "done" | "done_or_question"): boolean {
    return isTerminal(task.status) || (until === "done_or_question" && task.status === "waiting_input");
  }

  async waitTask(id: string, opts: { timeoutMs?: number; until?: "done" | "done_or_question" } = {}): Promise<Task> {
    const until = opts.until ?? "done";
    const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
    for (;;) {
      const task = this.tasks.get(id);
      if (!task) throw new NotFoundError(`task ${id}`);
      if (this.satisfied(task, until) || Date.now() >= deadline) return task;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.max(1, deadline - Date.now()));
        this.waiters.add(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  private touch(): void {
    for (const w of [...this.waiters]) w();
    this.waiters.clear();
  }

  async sendMessage(id: string, text: string, ctx?: { clientId?: string }): Promise<void> {
    if (!this.tasks.has(id)) throw new NotFoundError(`task ${id}`);
    this.messages.push({ id, text, clientId: ctx?.clientId });
  }

  async cancelTask(id: string): Promise<Task> {
    const task = this.tasks.get(id);
    if (!task) throw new NotFoundError(`task ${id}`);
    if (!isTerminal(task.status)) task.status = "cancelled";
    this.touch();
    return task;
  }

  async listTasks(filter: TaskFilter = {}): Promise<Task[]> {
    return [...this.tasks.values()]
      .filter((t) => (!filter.status || filter.status.includes(t.status)) && (!filter.clientId || t.clientId === filter.clientId))
      .slice(0, filter.limit ?? 50);
  }

  async listArtifacts(id: string): Promise<ArtifactRef[]> {
    return [...this.artifacts.values()].map((a) => a.ref).filter((r) => r.taskId === id);
  }

  async readArtifact(id: string, artifactId: string): Promise<{ ref: ArtifactRef; bytes: Buffer }> {
    const a = this.artifacts.get(artifactId);
    if (!a || a.ref.taskId !== id) throw new NotFoundError(`artifact ${artifactId}`);
    return a;
  }

  async answerQuestion(taskId: string, questionId: string, answer: Answer): Promise<Task> {
    const task = this.tasks.get(taskId);
    if (!task?.pendingQuestion || task.pendingQuestion.id !== questionId) throw new NotFoundError(`question ${questionId}`);
    task.pendingQuestion = undefined;
    task.status = "running";
    this.lastAnswer = answer;
    this.touch();
    return task;
  }
  lastAnswer: Answer | undefined;

  async *events(id: string, opts: { afterSeq?: number; signal?: AbortSignal } = {}): AsyncIterable<TaskEvent> {
    for (const e of this.events_.get(id) ?? []) if (e.seq > (opts.afterSeq ?? 0)) yield e;
    const task = this.tasks.get(id);
    if (task && !isTerminal(task.status)) await new Promise<void>((resolve) => opts.signal?.addEventListener("abort", () => resolve(), { once: true }));
  }

  subscribe(): () => void {
    return () => undefined;
  }

  async shutdown(): Promise<void> {}

  seed(init: Partial<Task> & { clientId?: string; prompt?: string } = {}): Task {
    const task: Task = {
      id: init.id ?? newId("task"),
      spec: { prompt: init.prompt ?? "seeded" },
      status: "running",
      agent: "fake",
      createdAt: new Date().toISOString(),
      usage: { ...EMPTY_USAGE },
      ...init,
    };
    this.tasks.set(task.id, task);
    this.events_.set(task.id, []);
    return task;
  }

  finish(id: string, result: TaskResult): void {
    const task = this.tasks.get(id);
    if (!task) return;
    task.status = result.outcome === "failure" ? "failed" : "succeeded";
    task.result = result;
    this.touch();
  }

  ask(id: string, partial: Partial<Question> = {}): Question {
    const task = this.tasks.get(id);
    if (!task) throw new Error("no task");
    const q: Question = { id: "q1", taskId: id, kind: "code", prompt: "Enter the SMS code", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), ...partial };
    task.pendingQuestion = q;
    task.status = "waiting_input";
    this.touch();
    return q;
  }

  addEvent(id: string, body: TaskEventBody): void {
    const list = this.events_.get(id) ?? [];
    list.push({ ...body, seq: list.length + 1, ts: new Date().toISOString(), taskId: id } as TaskEvent);
    this.events_.set(id, list);
  }

  addArtifact(taskId: string, init: { name: string; kind?: ArtifactRef["kind"]; mime: string; data: Buffer | string }): ArtifactRef {
    const bytes = Buffer.isBuffer(init.data) ? init.data : Buffer.from(init.data);
    const ref: ArtifactRef = { id: newId("art"), taskId, name: init.name, kind: init.kind ?? "file", mime: init.mime, bytes: bytes.length, createdAt: new Date().toISOString(), path: `artifacts/${init.name}` };
    this.artifacts.set(ref.id, { ref, bytes });
    return ref;
  }
}

/** Minimal in-memory Vault (previews only; getField is unused by the server). */
export class FakeVault implements Vault {
  unlocked = true;
  entries = new Map<string, SecretPreview>();
  async list(filter: { kind?: SecretKind; site?: string; query?: string } = {}): Promise<SecretPreview[]> {
    return [...this.entries.values()].filter((e) => (!filter.kind || e.kind === filter.kind) && (!filter.site || e.site === filter.site));
  }
  async preview(id: string) {
    return this.entries.get(id);
  }
  async add(input: SecretInput): Promise<SecretPreview> {
    const now = new Date().toISOString();
    const p: SecretPreview = { id: newId("sec"), kind: input.kind, label: input.label, site: input.site, fields: Object.keys(input.fields), hints: {}, tags: input.tags ?? [], createdAt: now, updatedAt: now };
    this.entries.set(p.id, p);
    return p;
  }
  async update(id: string, patch: Partial<Omit<SecretInput, "kind">> = {}): Promise<SecretPreview> {
    const p = this.entries.get(id);
    if (!p) throw new NotFoundError("secret");
    const fields = new Set(p.fields);
    for (const [name, value] of Object.entries(patch.fields ?? {})) {
      if (value === "") fields.delete(name);
      else fields.add(name);
    }
    const next: SecretPreview = {
      ...p,
      ...(patch.label ? { label: patch.label } : {}),
      site: patch.site === undefined ? p.site : patch.site || undefined,
      fields: [...fields],
      tags: patch.tags ?? p.tags,
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(id, next);
    return next;
  }
  async remove(id: string): Promise<boolean> {
    return this.entries.delete(id);
  }
  async getField(): Promise<string> {
    throw new Error("not available in tests");
  }
  async totp(): Promise<{ code: string; expiresInSec: number }> {
    return { code: "000000", expiresInSec: 30 };
  }
  generate(): string {
    return "generated";
  }
  async registerRedactions(): Promise<void> {}
  lock(): void {
    this.unlocked = false;
  }
}

export interface TestServer {
  server: RunningServer;
  url: string;
  config: Config;
  paths: Paths;
  home: string;
  engine: FakeEngine;
  vault: FakeVault;
  tokens: TokenStore;
  audit: AuditLog;
  logs: string[];
  logger: Logger;
  /** Create a bearer token and return its secret. */
  token(name?: string, scopes?: Scope[]): string;
  close(): Promise<void>;
}

export async function startTestServer(overrides: { server?: Record<string, unknown>; vault?: boolean } = {}): Promise<TestServer> {
  const home = mkdtempSync(join(tmpdir(), "penny-server-"));
  const p = paths(home);
  const config = configSchema.parse({ server: { host: "127.0.0.1", ...overrides.server } } satisfies ConfigInput);
  const logs: string[] = [];
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });
  const engine = new FakeEngine();
  const vault = new FakeVault();
  const tokens = new TokenStore(p.tokensFile, { defaultTtlDays: config.server.tokenTtlDays });
  const audit = new AuditLog(p.auditLog);
  const server = await startServer({ config: { ...config, server: { ...config.server, port: 0 } }, paths: p, engine, vault: overrides.vault === false ? undefined : vault, logger, tokens, audit });
  return {
    server,
    url: server.url,
    config,
    paths: p,
    home,
    engine,
    vault,
    tokens,
    audit,
    logs,
    logger,
    token: (name = "tester", scopes: Scope[] = ["tasks"]) => tokens.create({ name, scopes }).token,
    close: async () => {
      await server.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export async function connectClient(baseUrl: string, token: string): Promise<{ client: Client; close(): Promise<void> }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

export function textOf(result: object): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.find((c) => c.type === "text")?.text ?? "";
}

export interface TaskJson {
  id: string;
  status: string;
  next: string;
  needs_answer?: { question_id: string; kind: string; prompt: string; options?: string[] };
  result?: { outcome: string; summary: string; data?: unknown; artifactIds: string[] };
  error?: string;
  events?: Array<{ seq: number; type: string; text?: string }>;
  [key: string]: unknown;
}

export function jsonOf<T = TaskJson>(result: object): T {
  return JSON.parse(textOf(result)) as T;
}
