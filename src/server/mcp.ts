import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isTerminal, type ArtifactRef, type Engine, type Task, type TaskEvent, type TaskSpec, type TaskStatus, type Vault } from "../types.js";
import { InvalidInputError, NotFoundError, PennyError, errorMessage } from "../util/errors.js";
import type { Logger } from "../util/logger.js";
import { describeText, type AuditLog, type AuditOutcome } from "./auth/audit.js";
import { hasScope } from "./auth/tokens.js";
import { truncate } from "../util/text.js";
import { VERSION } from "../version.js";

/** The authenticated caller a per-request MCP server acts for. */
interface Principal {
  /** Token id (or "local" for stdio). */
  id: string;
  /** Client name; stored as `Task.clientId` and used for ownership checks. */
  name: string;
  scopes: readonly string[];
}

export interface McpDeps {
  engine: Engine;
  vault?: Vault;
  audit?: AuditLog;
  logger: Logger;
  principal: Principal;
  ip?: string;
  requestId?: string;
  /** Upper bound for any long-poll (start_task wait, wait_task). Keep it under proxy idle timeouts (Cloudflare: 100 s). */
  waitCapSec?: number;
}

export const DEFAULT_WAIT_CAP_SEC = 90;
const TEXT_ARTIFACT_CAP = 32 * 1024;
const TOTAL_INLINE_CAP = 128 * 1024;
const IMAGE_CAP = 1024 * 1024;
const MAX_INLINE_IMAGES = 4;
const RESOURCE_BLOB_CAP = 8 * 1024 * 1024;
const EVENT_TEXT_CAP = 500;
const EVENT_IDLE_MS = 150;

const INSTRUCTIONS = [
  "penny-cua runs browser/desktop tasks on a real computer using a cheap agent.",
  "Workflow: start_task (optionally with wait=60 to long-poll in the same call) -> if status is waiting_input answer the pending question with answer_question -> read result from get_task/wait_task -> get_artifacts for screenshots/files.",
  "Prefer wait_task over polling get_task. Tasks can take minutes; a wait that times out just returns the current state, call it again.",
  "Never send passwords or card numbers in prompts: store passwords with the local CLI (penny-cua vault add) and refer to them by label. Cards are never stored; payments go through Link.",
].join(" ");

const statusEnum = z.enum(["queued", "running", "waiting_input", "succeeded", "failed", "cancelled", "timed_out", "budget_exceeded", "step_limit"]);
const taskId = z.string().min(1).max(64).describe("Task id returned by start_task.");

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/** Compact, LLM-oriented view of a task. A pending question is surfaced first so callers cannot miss it. */
function taskView(task: Task, opts: { includePrompt?: boolean } = {}): Record<string, unknown> {
  const q = task.pendingQuestion && !task.pendingQuestion.answeredAt ? task.pendingQuestion : undefined;
  const next = q
    ? "A human decision is needed: call answer_question with this question_id."
    : isTerminal(task.status)
      ? task.result?.artifactIds.length
        ? "Finished. Call get_artifacts for screenshots/files."
        : "Finished."
      : "Still in progress: call wait_task to block until it finishes or needs input.";
  return {
    ...(q
      ? {
          needs_answer: {
            question_id: q.id,
            kind: q.kind,
            prompt: q.prompt,
            ...(q.options ? { options: q.options } : {}),
            ...(q.payment ? { payment: q.payment } : {}),
            ...(q.screenshotArtifactId ? { screenshot_artifact_id: q.screenshotArtifactId } : {}),
            expires_at: q.expiresAt,
          },
        }
      : {}),
    id: task.id,
    status: task.status,
    next,
    ...(opts.includePrompt ? { prompt: truncate(task.spec.prompt, 400) } : {}),
    ...(task.result ? { result: task.result } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.lastActivity ? { last_activity: task.lastActivity } : {}),
    usage: { steps: task.usage.steps, turns: task.usage.turns, actions: task.usage.actions, models: task.usage.models, vision_calls: task.usage.visionCalls, escalations: task.usage.escalations, cost_usd: task.usage.costUsd, cost_source: task.usage.costSource, total_tokens: task.usage.totalTokens, input_tokens: task.usage.inputTokens, cached_tokens: task.usage.cachedTokens, output_tokens: task.usage.outputTokens },
    agent: task.agent,
    created_at: task.createdAt,
    ...(task.startedAt ? { started_at: task.startedAt } : {}),
    ...(task.finishedAt ? { finished_at: task.finishedAt } : {}),
    ...(task.notBefore ? { not_before: task.notBefore } : {}),
  };
}

function eventView(e: TaskEvent): Record<string, unknown> {
  return JSON.parse(JSON.stringify(e, (_k, v: unknown) => (typeof v === "string" ? truncate(v, EVENT_TEXT_CAP) : v))) as Record<string, unknown>;
}

async function collectEvents(engine: Engine, id: string, afterSeq: number | undefined, limit: number): Promise<TaskEvent[]> {
  const ac = new AbortController();
  const it = engine.events(id, { afterSeq, signal: ac.signal })[Symbol.asyncIterator]();
  const out: TaskEvent[] = [];
  try {
    while (out.length < 5000) {
      const next = it.next();
      next.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const idle = new Promise<"idle">((resolve) => {
        timer = setTimeout(() => resolve("idle"), EVENT_IDLE_MS);
      });
      const res = await Promise.race([next, idle]);
      clearTimeout(timer);
      if (res === "idle" || res.done) break;
      out.push(res.value);
    }
  } finally {
    ac.abort();
    await it.return?.(undefined)?.catch(() => undefined);
  }
  return out.slice(-limit);
}

function artifactUri(taskIdValue: string, artifactId: string): string {
  return `penny://tasks/${taskIdValue}/artifacts/${artifactId}`;
}

function isTextual(ref: ArtifactRef): boolean {
  return ref.mime.startsWith("text/") || ref.mime === "application/json" || ref.mime.endsWith("+json");
}

function requireUnlocked(vault: Vault): void {
  if (!vault.unlocked) throw new PennyError("the vault is locked; unlock it on the host (penny-cua vault unlock)", "vault_locked", 423);
}

function toolError(err: unknown, requestId: string | undefined, logger: Logger): { result: CallToolResult; outcome: AuditOutcome; code: string } {
  if (err instanceof PennyError) {
    const outcome: AuditOutcome = err.code === "forbidden" ? "denied" : "error";
    return { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: err.code, message: err.message } }) }] }, outcome, code: err.code };
  }
  logger.error("mcp tool failed", { requestId, error: errorMessage(err) });
  const message = `internal error${requestId ? ` (request ${requestId})` : ""}`;
  return { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "internal", message } }) }] }, outcome: "error", code: "internal" };
}

/**
 * Build an MCP server bound to one authenticated principal. Tools the principal's scopes do not
 * allow are not registered at all, so they neither appear in `tools/list` nor consume the caller's context.
 */
export function createMcpServer(deps: McpDeps): McpServer {
  const { engine, vault, principal, logger } = deps;
  const waitCap = deps.waitCapSec ?? DEFAULT_WAIT_CAP_SEC;
  const server = new McpServer({ name: "penny-cua", version: VERSION }, { instructions: INSTRUCTIONS });
  const isAdmin = hasScope(principal.scopes, "admin");

  type Note = (m: { taskId?: string; detail?: string }) => void;
  const guarded =
    <A>(action: string, fn: (args: A, note: Note) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      const meta: { taskId?: string; detail?: string } = {};
      const rawId = (args as Record<string, unknown> | undefined)?.["task_id"];
      if (typeof rawId === "string") meta.taskId = rawId;
      const finish = (outcome: AuditOutcome, extra?: string) =>
        deps.audit?.record({ client: principal.name, ip: deps.ip, action, outcome, requestId: deps.requestId, taskId: meta.taskId, detail: extra ?? meta.detail });
      try {
        const result = await fn(args, (m) => Object.assign(meta, m));
        finish("ok");
        return result;
      } catch (err) {
        const mapped = toolError(err, deps.requestId, logger);
        finish(mapped.outcome, mapped.code);
        return mapped.result;
      }
    };

  const loadTask = async (id: string): Promise<Task> => {
    const task = await engine.getTask(id);
    if (!task || !(isAdmin || task.clientId === principal.name)) throw new NotFoundError(`task ${id}`);
    return task;
  };

  if (hasScope(principal.scopes, "tasks")) {
    registerTaskTools();
    registerResources();
  }
  if (vault && hasScope(principal.scopes, "vault:read")) {
    server.registerTool(
      "vault_list",
      {
        title: "List vault entries",
        description: "List stored credentials as previews (id, kind, label, site, field names, masked hints). Secret values are never returned. Use the label/site in task prompts so the agent can sign in with them.",
        inputSchema: {
          query: z.string().max(100).optional().describe("Substring match on label/site/tags."),
          kind: z.enum(["login", "totp", "api_key", "note", "generic"]).optional(),
          site: z.string().max(253).optional().describe("Hostname, e.g. github.com."),
        },
        annotations: { readOnlyHint: true },
      },
      guarded("vault_list", async (args: { query?: string; kind?: "login" | "totp" | "api_key" | "note" | "generic"; site?: string }) => {
        requireUnlocked(vault);
        const entries = (await vault.list(args)).filter((p) => p.kind !== "card");
        return json({ count: entries.length, entries: entries.slice(0, 200) });
      }),
    );
  }
  if (vault && hasScope(principal.scopes, "vault:write")) {
    server.registerTool(
      "vault_remove",
      {
        title: "Remove a vault entry",
        description: "Permanently delete a stored credential by id (from vault_list).",
        inputSchema: { id: z.string().min(1).max(64) },
        annotations: { destructiveHint: true },
      },
      guarded("vault_remove", async (args: { id: string }, note) => {
        requireUnlocked(vault);
        note({ detail: `vault:${args.id}` });
        return json({ removed: await vault.remove(args.id) });
      }),
    );
    server.registerTool(
      "vault_add",
      {
        title: "Add a vault entry",
        description:
          "Store a credential in the local encrypted vault. WARNING: the secret value travels through you (the calling agent) and its conversation log. Prefer asking the user to run `penny-cua vault add` on the host; use this only for low-risk secrets the user explicitly handed you. Returns a preview, never the value.",
        inputSchema: {
          kind: z.enum(["login", "totp", "api_key", "note", "generic"]),
          label: z.string().min(1).max(100),
          site: z.string().max(253).optional().describe("Hostname the secret applies to, e.g. github.com."),
          fields: z.record(z.string().max(100), z.string().max(8192)).refine((f) => Object.keys(f).length > 0 && Object.keys(f).length <= 32, "1-32 fields"),
          tags: z.array(z.string().max(40)).max(20).optional(),
        },
      },
      guarded("vault_add", async (args: { kind: "login" | "totp" | "api_key" | "note" | "generic"; label: string; site?: string; fields: Record<string, string>; tags?: string[] }, note) => {
        requireUnlocked(vault);
        const preview = await vault.add(args);
        note({ detail: `vault:${preview.id} kind=${preview.kind}` });
        return json({ added: preview });
      }),
    );
  }

  return server;

  function registerTaskTools(): void {
    server.registerTool(
      "start_task",
      {
        title: "Start a computer-use task",
        description:
          "Hand a browser/desktop job to a cheap computer-use agent. Describe the goal and the success criteria in prompt; refer to stored credentials by vault label, never include secrets. Returns immediately with a task id (status queued/running) unless wait is set. Set wait (seconds, up to the cap) to long-poll in the same call: the call returns early if the task finishes or asks you a question. The agent may pause with a question (status waiting_input): answer it with answer_question.",
        inputSchema: {
          prompt: z.string().min(1).max(20_000).describe("What to do and what to return."),
          startUrl: z.url().max(2048).optional().describe("Page to open first."),
          profile: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().describe("Persistent browser profile (keeps logins/cookies). Default: \"default\"."),
          maxSteps: z.number().int().min(1).max(1000).optional(),
          timeoutSec: z.number().int().min(10).max(86_400).optional(),
          budgetUsd: z.number().positive().max(1000).optional().describe("Abort with budget_exceeded above this cost."),
          outputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema the final result.data should satisfy."),
          callbackUrl: z.url().max(2048).optional().describe("Webhook POSTed when the task finishes or needs input."),
          headless: z.boolean().optional(),
          allowedDomains: z.array(z.string().max(253)).max(50).optional().describe("Restrict navigation to these domains."),
          resumeFrom: z.string().max(64).optional().describe("Task id whose session this task continues."),
          scheduleHint: z.enum(["now", "off_peak"]).optional().describe("off_peak defers the start to a cheaper provider window when the daemon allows it."),
          wait: z.number().min(0).max(waitCap).optional().describe(`Seconds to long-poll for completion or a question (max ${waitCap}).`),
        },
      },
      guarded("start_task", async (args: { prompt: string; wait?: number } & Omit<TaskSpec, "prompt">, note) => {
        const { wait, ...rest } = args;
        if (rest.resumeFrom) await loadTask(rest.resumeFrom);
        const task = await engine.startTask(rest, { clientId: principal.name });
        note({ taskId: task.id, detail: describeText(args.prompt) });
        if (!wait) return json(taskView(task));
        return json(taskView(await engine.waitTask(task.id, { timeoutMs: wait * 1000, until: "done_or_question" })));
      }),
    );

    server.registerTool(
      "get_task",
      {
        title: "Get task status",
        description: "Current status, result, usage and any pending question of a task. Cheap, non-blocking. To wait for progress use wait_task instead of calling this in a loop.",
        inputSchema: {
          task_id: taskId,
          include_events: z.boolean().optional().describe("Include recent agent events (messages, tool calls)."),
          after_seq: z.number().int().min(0).optional().describe("With include_events: only events after this seq."),
          event_limit: z.number().int().min(1).max(200).optional().describe("Max events returned (default 25, newest)."),
        },
        annotations: { readOnlyHint: true },
      },
      guarded("get_task", async (args: { task_id: string; include_events?: boolean; after_seq?: number; event_limit?: number }) => {
        const task = await loadTask(args.task_id);
        const view = taskView(task, { includePrompt: true });
        if (!args.include_events) return json(view);
        const events = await collectEvents(engine, task.id, args.after_seq, args.event_limit ?? 25);
        return json({ ...view, events: events.map(eventView) });
      }),
    );

    server.registerTool(
      "wait_task",
      {
        title: "Wait for a task",
        description: `Block until the task finishes (until=done) or finishes/asks a question (until=done_or_question, default), for at most timeout_sec (max ${waitCap}). Use this instead of polling get_task. On timeout it returns the current state, not an error: call it again.`,
        inputSchema: {
          task_id: taskId,
          timeout_sec: z.number().min(1).max(waitCap).optional().describe(`Default ${Math.min(60, waitCap)}.`),
          until: z.enum(["done", "done_or_question"]).optional(),
        },
        annotations: { readOnlyHint: true },
      },
      guarded("wait_task", async (args: { task_id: string; timeout_sec?: number; until?: "done" | "done_or_question" }) => {
        await loadTask(args.task_id);
        const task = await engine.waitTask(args.task_id, { timeoutMs: (args.timeout_sec ?? Math.min(60, waitCap)) * 1000, until: args.until ?? "done_or_question" });
        return json(taskView(task, { includePrompt: true }));
      }),
    );

    server.registerTool(
      "send_message",
      {
        title: "Send a message to a running task",
        description: "Steer a running task: the text is delivered to the computer-use agent as an extra instruction (for example a correction or missing detail). To answer a question the task asked, use answer_question instead.",
        inputSchema: { task_id: taskId, text: z.string().min(1).max(4000) },
      },
      guarded("send_message", async (args: { task_id: string; text: string }, note) => {
        const task = await loadTask(args.task_id);
        if (isTerminal(task.status)) throw new PennyError(`task is already ${task.status}`, "conflict", 409);
        note({ detail: describeText(args.text) });
        await engine.sendMessage(task.id, args.text, { clientId: principal.name });
        return json({ ok: true });
      }),
    );

    server.registerTool(
      "cancel_task",
      {
        title: "Cancel a task",
        description: "Stop a queued or running task. Safe to call on a finished task (returns its final state).",
        inputSchema: { task_id: taskId, reason: z.string().max(200).optional() },
        annotations: { destructiveHint: true },
      },
      guarded("cancel_task", async (args: { task_id: string; reason?: string }) => {
        await loadTask(args.task_id);
        return json(taskView(await engine.cancelTask(args.task_id, args.reason)));
      }),
    );

    server.registerTool(
      "list_tasks",
      {
        title: "List tasks",
        description: "Recent tasks (newest first) with status and cost. Use get_task for details.",
        inputSchema: {
          status: z.array(statusEnum).max(9).optional().describe("Only these statuses."),
          limit: z.number().int().min(1).max(100).optional().describe("Default 20."),
        },
        annotations: { readOnlyHint: true },
      },
      guarded("list_tasks", async (args: { status?: TaskStatus[]; limit?: number }) => {
        const tasks = await engine.listTasks({ status: args.status, limit: args.limit ?? 20, ...(isAdmin ? {} : { clientId: principal.name }) });
        return json({
          count: tasks.length,
          tasks: tasks.map((t) => ({
            id: t.id,
            status: t.status,
            prompt: truncate(t.spec.prompt, 80),
            created_at: t.createdAt,
            cost_usd: t.usage.costUsd,
            ...(t.pendingQuestion && !t.pendingQuestion.answeredAt ? { needs_answer: true } : {}),
          })),
        });
      }),
    );

    server.registerTool(
      "get_artifacts",
      {
        title: "Get task artifacts",
        description: `List a task's artifacts (screenshots, files, extracted data). With include_data, small text/JSON artifacts (<=${TEXT_ARTIFACT_CAP / 1024} KB) are inlined, small screenshots (<=1 MB, max ${MAX_INLINE_IMAGES}) come back as images, and everything else is metadata plus a resource_uri you can read as an MCP resource.`,
        inputSchema: { task_id: taskId, include_data: z.boolean().optional() },
        annotations: { readOnlyHint: true },
      },
      guarded("get_artifacts", async (args: { task_id: string; include_data?: boolean }) => {
        const task = await loadTask(args.task_id);
        const refs = await engine.listArtifacts(task.id);
        const images: CallToolResult["content"] = [];
        let inlineBudget = TOTAL_INLINE_CAP;
        const entries: Record<string, unknown>[] = [];
        for (const ref of refs) {
          const entry: Record<string, unknown> = { id: ref.id, name: ref.name, kind: ref.kind, mime: ref.mime, bytes: ref.bytes, created_at: ref.createdAt, resource_uri: artifactUri(task.id, ref.id) };
          entries.push(entry);
          if (!args.include_data) continue;
          if (isTextual(ref) && ref.bytes <= TEXT_ARTIFACT_CAP && ref.bytes <= inlineBudget) {
            const { bytes } = await engine.readArtifact(task.id, ref.id);
            entry["text"] = bytes.toString("utf8");
            inlineBudget -= bytes.length;
          } else if (ref.mime.startsWith("image/") && ref.bytes <= IMAGE_CAP && images.length < MAX_INLINE_IMAGES) {
            const { bytes } = await engine.readArtifact(task.id, ref.id);
            images.push({ type: "image", data: bytes.toString("base64"), mimeType: ref.mime });
            entry["image_index"] = images.length - 1;
          }
        }
        return { content: [{ type: "text", text: JSON.stringify({ task_id: task.id, count: entries.length, artifacts: entries }) }, ...images] };
      }),
    );

    server.registerTool(
      "answer_question",
      {
        title: "Answer a task's question",
        description:
          "Answer the pending question shown as needs_answer in a task. value: for code/text the text itself; for choice one of the options; for approval/payment one of approved|denied (a payment is approved in the Link app, never by this answer: approved only re-checks, denied cancels it); for approval-type human steps use done|cannot. Only relay answers a real human gave you; do not guess codes.",
        inputSchema: { task_id: taskId, question_id: z.string().min(1).max(64), value: z.string().min(1).max(2000) },
      },
      guarded("answer_question", async (args: { task_id: string; question_id: string; value: string }) => {
        await loadTask(args.task_id);
        return json(taskView(await engine.answerQuestion(args.task_id, args.question_id, { value: args.value, by: principal.name })));
      }),
    );
  }

  function registerResources(): void {
    server.registerResource(
      "task",
      new ResourceTemplate("penny://tasks/{id}", {
        list: async () => {
          const tasks = await engine.listTasks({ limit: 50, ...(isAdmin ? {} : { clientId: principal.name }) });
          return { resources: tasks.map((t) => ({ uri: `penny://tasks/${t.id}`, name: `task ${t.id}`, description: truncate(t.spec.prompt, 80), mimeType: "application/json" })) };
        },
      }),
      { title: "Task", description: "Task status, result and pending question as JSON.", mimeType: "application/json" },
      async (uri, vars): Promise<ReadResourceResult> => {
        const task = await loadTask(String(vars["id"]));
        return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(taskView(task, { includePrompt: true })) }] };
      },
    );
    server.registerResource(
      "task-artifact",
      new ResourceTemplate("penny://tasks/{id}/artifacts/{artifactId}", { list: undefined }),
      { title: "Task artifact", description: "A single artifact file of a task (text inline, binary as base64)." },
      async (uri, vars): Promise<ReadResourceResult> => {
        const task = await loadTask(String(vars["id"]));
        const { ref, bytes } = await engine.readArtifact(task.id, String(vars["artifactId"]));
        if (bytes.length > RESOURCE_BLOB_CAP) throw new InvalidInputError(`artifact is ${bytes.length} bytes; limit is ${RESOURCE_BLOB_CAP}`);
        return { contents: [isTextual(ref) ? { uri: uri.href, mimeType: ref.mime, text: bytes.toString("utf8") } : { uri: uri.href, mimeType: ref.mime, blob: bytes.toString("base64") }] };
      },
    );
  }
}

/** Serve MCP over stdin/stdout for a local parent process (full trust: all scopes). Logs must go to stderr. */
export async function createStdioServer(opts: Omit<McpDeps, "principal" | "ip" | "requestId">): Promise<{ server: McpServer; close(): Promise<void> }> {
  const server = createMcpServer({ ...opts, principal: { id: "local", name: "stdio", scopes: ["admin"] } });
  await server.connect(new StdioServerTransport());
  return { server, close: () => server.close() };
}
