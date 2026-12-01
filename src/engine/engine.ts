import { allowedDomainsError } from "../browser/domains.js";
import { sanitizeProfileName } from "../browser/launch.js";
import { resolveSecretRef } from "../config/load.js";
import {
  EMPTY_USAGE,
  isTerminal,
  type Answer,
  type ArtifactRef,
  type Engine,
  type Question,
  type Task,
  type TaskEvent,
  type TaskEventBody,
  type TaskFilter,
  type TaskSpec,
} from "../types.js";
import { ConflictError, errorMessage, InvalidInputError, NotFoundError, PennyError } from "../util/errors.js";
import { newId } from "../util/ids.js";
import { maskedValues, recordedForms } from "../util/redact.js";
import { nowIso } from "../util/time.js";
import { resolveAgentConfig } from "./acp/presets.js";
import { EngineBusyError, startControlServer, type ControlServer } from "./control.js";
import type { EngineDeps } from "./deps.js";
import { HitlBroker } from "./hitl.js";
import { SpendLedger } from "./ledger.js";
import { BrowserParking } from "./parking.js";
import { TaskRun, type RunHost, type RunOutcome } from "./runner.js";
import { describeWindow, isPeak, nextOffPeak } from "./schedule.js";
import { TaskStore } from "./store.js";
import { ToolsRpcServer } from "./tools/rpc-server.js";
import { createWebhookSender, type WebhookEvent, type WebhookSender } from "./webhook.js";

const DEFAULT_WAIT_MS = 30_000;
/** How many daemon restarts a task is resumed through before it is failed, so a task that keeps killing the daemon cannot loop. */
const MAX_RECOVERIES = 3;
const MAX_PROMPT_CHARS = 50_000;
const MAX_MESSAGE_CHARS = 8_000;

interface Entry {
  /** The task as the API shows it (views redact it further). After a restart its prompt is the redacted copy. */
  task: Task;
  run?: TaskRun;
  recovery?: { unansweredQuestion?: string };
  /** The prompt as written, when `task` holds only the redacted copy (from execution.json after a restart). Runner only. */
  executionPrompt?: string;
}

function profileOf(task: Task): string {
  return sanitizeProfileName(task.spec.profile ?? "default");
}

/** The engine plus the lifecycle hooks the daemon needs. */
export interface PennyEngine extends Engine {
  /** Start the tools RPC server, recover tasks from a previous process and begin processing the queue. Idempotent. */
  start(): Promise<void>;
  readonly rpc: ToolsRpcServer;
}

/**
 * Create the task engine. Call `start()` (or just submit a task, which starts it) before use.
 * Step, time and budget caps are ceilings set by `config.limits`: a task may ask for less, never more.
 */
export function createEngine(deps: EngineDeps): PennyEngine {
  return new TaskEngine(deps);
}

class TaskEngine implements PennyEngine {
  readonly rpc: ToolsRpcServer;
  private readonly store: TaskStore;
  private readonly ledger: SpendLedger;
  private readonly hitl: HitlBroker;
  private readonly browsers: BrowserParking;
  private readonly webhook: WebhookSender;
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(event: TaskEvent) => void>();
  private readonly taskListeners = new Map<string, Set<(event: TaskEvent) => void>>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly now: () => Date;
  private readonly maxWaitMs: number;
  private startPromise: Promise<void> | undefined;
  private pumpTimer: NodeJS.Timeout | undefined;
  private control: ControlServer | undefined;
  private stopping = false;

  constructor(private readonly deps: EngineDeps) {
    this.now = deps.now ?? (() => new Date());
    this.maxWaitMs = deps.maxWaitMs ?? 120_000;
    this.store = new TaskStore(deps.paths.tasksDir, deps.redactor);
    this.ledger = new SpendLedger(deps.paths.home, this.now);
    this.rpc = new ToolsRpcServer(deps.logger);
    this.browsers = new BrowserParking(deps.config.browser.parkSec * 1000, deps.logger);
    this.webhook =
      deps.webhook ??
      createWebhookSender({
        config: deps.config.callbacks,
        resolveSecret: (ref) => resolveSecretRef(ref, deps.vault),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        logger: deps.logger,
        redactor: deps.redactor,
      });
    this.hitl = new HitlBroker(
      {
        getTask: (id) => this.entries.get(id)?.task,
        update: (id, mutate) => this.update(id, mutate),
        emit: (id, body) => this.emit(id, body),
        onQuestion: (task, question) => this.announceQuestion(task, question),
        screenshot: (id) => this.entries.get(id)?.run?.captureScreenshot() ?? Promise.resolve(undefined),
        waited: (id, ms) => this.entries.get(id)?.run?.extendDeadline(ms),
      },
      deps.config.limits.questionTimeoutSec,
      () => this.now().getTime(),
    );
  }

  /* ----------------------------------------------------------- lifecycle */

  start(): Promise<void> {
    this.startPromise ??= this.doStart();
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    this.control = await startControlServer(this, this.deps.paths.runDir, this.deps.logger).catch((err: unknown) => {
      if (err instanceof EngineBusyError) throw err;
      this.deps.logger.warn("control socket unavailable", { error: errorMessage(err) });
      return undefined;
    });
    await this.rpc.start();
    this.store.reconcileOrphans();
    for (const task of this.store.loadAll()) {
      if (task.spec.callbackSecret) this.deps.redactor.add(task.spec.callbackSecret);
      // task.json holds the redacted prompt and stays the public task; the prompt as written goes to the runner only.
      const executionPrompt = this.store.recoverExecutionPrompt(task);
      // A fresh daemon's redactor does not know the values the saved prompt masked (vault values register later):
      // learn them from the private copy, so nothing the agent echoes back reaches a public field unredacted.
      if (executionPrompt !== undefined) {
        // The exact values recorded at save time; a sidecar from before they were recorded falls back to reading
        // them off the redacted prompt.
        const recorded = this.store.executionSecrets(task.id);
        const values = recorded.length > 0 ? recorded.flatMap(recordedForms) : maskedValues(executionPrompt, task.spec.prompt);
        for (const value of values) this.deps.redactor.add(value);
      }
      this.entries.set(task.id, { task, ...(executionPrompt !== undefined ? { executionPrompt } : {}) });
    }
    this.recover();
    for (const notifier of this.deps.notifiers ?? []) {
      await notifier
        .start((taskId, questionId, answer) => this.answerQuestion(taskId, questionId, answer).then(() => undefined))
        .catch((err: unknown) => this.deps.logger.warn("notifier failed to start", { notifier: notifier.name, error: errorMessage(err) }));
    }
    this.pump();
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.pumpTimer);
    const runs = [...this.entries.values()].filter((e) => e.run);
    for (const entry of runs) entry.run?.interrupt();
    let giveUp: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(runs.map((e) => e.run && this.waitSettled(e))),
      new Promise((resolve) => (giveUp = setTimeout(resolve, (this.deps.killGraceMs ?? 4000) + 3000))),
    ]);
    clearTimeout(giveUp);
    await this.browsers.closeAll();
    for (const notifier of this.deps.notifiers ?? []) await notifier.stop().catch(() => undefined);
    await this.control?.close().catch(() => undefined);
    await this.rpc.stop();
  }

  private waitSettled(entry: Entry): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => (entry.run ? void setTimeout(check, 25) : resolve());
      check();
    });
  }

  private recover(): void {
    for (const entry of this.entries.values()) {
      const { task } = entry;
      if (task.status !== "running" && task.status !== "waiting_input") continue;
      const runtime = this.store.readRuntime(task.id);
      const resumable = Boolean(runtime.sessionId && runtime.resumable) && (runtime.recoveries ?? 0) < MAX_RECOVERIES;
      const wasWaiting = task.status === "waiting_input";
      if (resumable) {
        entry.recovery = { ...(task.pendingQuestion ? { unansweredQuestion: task.pendingQuestion.prompt } : {}) };
        this.store.writeRuntime(task.id, { ...runtime, recoveries: (runtime.recoveries ?? 0) + 1 });
        this.update(task.id, (t) => {
          t.status = "queued";
          delete t.pendingQuestion;
        });
        this.emit(task.id, { type: "log", level: "warn", text: "daemon restarted; re-queued to continue the saved agent session" });
        continue;
      }
      const error = wasWaiting ? "daemon restarted while waiting for input" : "daemon restarted while the task was running";
      this.update(task.id, (t) => {
        t.status = "failed";
        t.error = error;
        t.finishedAt = nowIso();
        t.result = { outcome: "failure", summary: error, artifactIds: [], error };
        delete t.pendingQuestion;
      });
      this.announceDone(task.id);
    }
  }

  /* ------------------------------------------------------------ Engine API */

  async startTask(spec: TaskSpec, ctx: { clientId?: string } = {}): Promise<Task> {
    await this.start();
    if (this.stopping) throw new ConflictError("engine is shutting down");
    this.validateSpec(spec);
    const agent = resolveAgentConfig(this.deps.config, spec.agent);
    const queued = [...this.entries.values()].filter((e) => e.task.status === "queued").length;
    if (queued >= this.deps.config.limits.maxQueued) throw new PennyError(`queue is full (${queued} tasks waiting)`, "queue_full", 429);
    if (spec.resumeFrom && !this.entries.has(spec.resumeFrom)) throw new NotFoundError(`task ${spec.resumeFrom}`);

    const task: Task = {
      id: newId("task"),
      spec,
      status: "queued",
      agent: agent.name,
      createdAt: nowIso(),
      usage: { ...EMPTY_USAGE },
      ...(ctx.clientId ? { clientId: ctx.clientId } : {}),
    };
    if (spec.callbackSecret) this.deps.redactor.add(spec.callbackSecret);
    const hint = this.applySchedule(task);
    this.entries.set(task.id, { task });
    this.store.save(task);
    this.emit(task.id, { type: "status", status: "queued" });
    if (hint) this.emit(task.id, { type: "log", level: "info", text: hint });
    this.pump();
    return this.view(task);
  }

  async getTask(id: string): Promise<Task | undefined> {
    const entry = this.entries.get(id);
    return entry ? this.view(entry.task) : undefined;
  }

  async waitTask(id: string, opts: { timeoutMs?: number; until?: "done" | "done_or_question" } = {}): Promise<Task> {
    const entry = this.require(id);
    const until = opts.until ?? "done";
    const ready = (): boolean => isTerminal(entry.task.status) || (until === "done_or_question" && entry.task.status === "waiting_input");
    if (!ready()) {
      const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? DEFAULT_WAIT_MS, 0), this.maxWaitMs);
      await new Promise<void>((resolve) => {
        const set = this.waiters.get(id) ?? new Set<() => void>();
        this.waiters.set(id, set);
        const timer = setTimeout(done, timeoutMs);
        function done(): void {
          clearTimeout(timer);
          set.delete(check);
          resolve();
        }
        const check = (): void => {
          if (ready()) done();
        };
        set.add(check);
      });
    }
    return this.view(entry.task);
  }

  async sendMessage(id: string, text: string, ctx: { clientId?: string } = {}): Promise<void> {
    const entry = this.require(id);
    const message = text.trim();
    if (!message) throw new InvalidInputError("message must not be empty");
    if (message.length > MAX_MESSAGE_CHARS) throw new InvalidInputError(`message is longer than ${MAX_MESSAGE_CHARS} characters`);
    if (isTerminal(entry.task.status)) throw new ConflictError(`task is already ${entry.task.status}`);
    if (entry.task.status === "queued" || !entry.run) {
      this.update(id, (t) => {
        t.spec = { ...t.spec, prompt: `${t.spec.prompt}\n\nAdditional instruction: ${message}` };
        if (entry.executionPrompt !== undefined) entry.executionPrompt = `${entry.executionPrompt}\n\nAdditional instruction: ${message}`;
      });
    } else {
      entry.run.enqueueMessage(message);
    }
    this.emit(id, { type: "message", role: "user", text: message });
    this.deps.logger.debug("message queued for task", { task: id, client: ctx.clientId });
  }

  async cancelTask(id: string, reason = "cancelled by caller"): Promise<Task> {
    const entry = this.require(id);
    const { task } = entry;
    if (isTerminal(task.status)) return this.view(task);
    if (!entry.run) {
      this.update(id, (t) => {
        t.status = "cancelled";
        t.error = reason;
        t.finishedAt = nowIso();
        t.result = { outcome: "failure", summary: reason, artifactIds: [], error: reason };
      });
      this.announceDone(id);
      return this.view(task);
    }
    entry.run.terminate("cancelled", reason);
    return this.waitTask(id, { timeoutMs: (this.deps.killGraceMs ?? 4000) + 5000 });
  }

  async listTasks(filter: TaskFilter = {}): Promise<Task[]> {
    const since = filter.since ? Date.parse(filter.since) : undefined;
    const tasks = [...this.entries.values()]
      .map((e) => e.task)
      .filter((t) => !filter.status || filter.status.includes(t.status))
      .filter((t) => !filter.clientId || t.clientId === filter.clientId)
      .filter((t) => since === undefined || Date.parse(t.createdAt) > since)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, filter.limit ?? 100);
    return tasks.map((t) => this.view(t));
  }

  async listArtifacts(id: string): Promise<ArtifactRef[]> {
    this.require(id);
    return this.store.listArtifacts(id);
  }

  async readArtifact(id: string, artifactId: string): Promise<{ ref: ArtifactRef; bytes: Buffer }> {
    this.require(id);
    return this.store.readArtifact(id, artifactId);
  }

  async answerQuestion(taskId: string, questionId: string, answer: Answer): Promise<Task> {
    this.require(taskId);
    return this.view(this.hitl.answer(taskId, questionId, answer));
  }

  async *events(id: string, opts: { afterSeq?: number; signal?: AbortSignal } = {}): AsyncIterable<TaskEvent> {
    this.require(id);
    const queue: TaskEvent[] = [];
    let wake: (() => void) | undefined;
    const set = this.taskListeners.get(id) ?? new Set<(event: TaskEvent) => void>();
    this.taskListeners.set(id, set);
    const listener = (event: TaskEvent): void => {
      queue.push(event);
      wake?.();
    };
    set.add(listener);
    const onAbort = (): void => wake?.();
    opts.signal?.addEventListener("abort", onAbort);
    try {
      let last = opts.afterSeq ?? 0;
      const emitFrom = function* (events: TaskEvent[]): Generator<TaskEvent> {
        for (const event of events) {
          if (event.seq <= last) continue;
          last = event.seq;
          yield event;
        }
      };
      for (const event of emitFrom(this.store.readEvents(id, last))) {
        yield event;
        if (event.type === "status" && isTerminal(event.status)) return;
      }
      for (;;) {
        for (const event of emitFrom(queue.splice(0))) {
          yield event;
          if (event.type === "status" && isTerminal(event.status)) return;
        }
        if (opts.signal?.aborted) return;
        if (isTerminal(this.entries.get(id)?.task.status ?? "failed") && queue.length === 0) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (queue.length > 0 || opts.signal?.aborted) resolve();
        });
        wake = undefined;
      }
    } finally {
      set.delete(listener);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  subscribe(listener: (event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /* -------------------------------------------------------------- internals */

  private validateSpec(spec: TaskSpec): void {
    if (typeof spec.prompt !== "string" || !spec.prompt.trim()) throw new InvalidInputError("prompt must not be empty");
    if (spec.prompt.length > MAX_PROMPT_CHARS) throw new InvalidInputError(`prompt is longer than ${MAX_PROMPT_CHARS} characters`);
    if (spec.allowedDomains !== undefined) {
      if (!Array.isArray(spec.allowedDomains)) throw new InvalidInputError("allowedDomains must be a list of host names");
      // An allowlist that names no usable host must not quietly become "every site allowed".
      const problem = allowedDomainsError(spec.allowedDomains);
      if (problem) throw new InvalidInputError(problem);
    }
    for (const key of ["maxSteps", "timeoutSec", "budgetUsd"] as const) {
      const value = spec[key];
      if (value !== undefined && !(typeof value === "number" && value > 0)) throw new InvalidInputError(`${key} must be a positive number`);
    }
  }

  private applySchedule(task: Task): string | undefined {
    const cfg = this.deps.config.schedule.offPeak;
    if (task.spec.scheduleHint !== "off_peak" || cfg.mode === "off") return undefined;
    const now = this.now();
    if (!isPeak(now, cfg)) return undefined;
    const next = nextOffPeak(now, cfg);
    if (cfg.mode === "hint") return `Peak pricing window now. ${describeWindow(cfg)} Next off-peak: ${next.toISOString()}. Starting immediately (schedule.offPeak.mode=hint).`;
    const latest = new Date(now.getTime() + cfg.maxDelaySec * 1000);
    const start = next.getTime() <= latest.getTime() ? next : latest;
    task.notBefore = start.toISOString();
    return `Deferred to ${task.notBefore} to run in the off-peak window. ${describeWindow(cfg)}`;
  }

  private require(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new NotFoundError(`task ${id}`);
    return entry;
  }

  private view(task: Task): Task {
    const copy = structuredClone(task);
    delete copy.spec.callbackSecret;
    return this.deps.redactor.redactValue(copy);
  }

  private update(id: string, mutate: (task: Task) => void): Task {
    const entry = this.require(id);
    const before = entry.task.status;
    mutate(entry.task);
    this.store.save(entry.task, entry.executionPrompt);
    if (entry.task.status !== before) {
      const { status, error } = entry.task;
      this.emit(id, { type: "status", status, ...(error && isTerminal(status) ? { error } : {}) });
    }
    for (const check of [...(this.waiters.get(id) ?? [])]) check();
    return entry.task;
  }

  private emit(taskId: string, body: TaskEventBody): void {
    const event = this.store.appendEvent(taskId, body);
    for (const listener of [...this.listeners, ...(this.taskListeners.get(taskId) ?? [])]) {
      try {
        listener(event);
      } catch (err) {
        this.deps.logger.warn("event listener failed", { error: errorMessage(err) });
      }
    }
  }

  private pump(): void {
    if (this.stopping) return;
    clearTimeout(this.pumpTimer);
    const maxConcurrent = this.deps.config.limits.maxConcurrent;
    const nowMs = this.now().getTime();
    const active = [...this.entries.values()].filter((e) => e.run);
    let running = active.length;
    // A Chromium profile can be open in only one browser, so tasks on the same profile run one after another
    // (a continuation then takes over the browser its source task parked).
    const busyProfiles = new Set(active.map((e) => profileOf(e.task)));
    let nextWake = Infinity;
    const queued = [...this.entries.values()].filter((e) => e.task.status === "queued" && !e.run).sort((a, b) => a.task.createdAt.localeCompare(b.task.createdAt));
    for (const entry of queued) {
      const notBefore = entry.task.notBefore ? Date.parse(entry.task.notBefore) : 0;
      if (notBefore > nowMs) {
        nextWake = Math.min(nextWake, notBefore);
        continue;
      }
      if (running >= maxConcurrent) break;
      const profile = profileOf(entry.task);
      if (busyProfiles.has(profile)) continue;
      busyProfiles.add(profile);
      running += 1;
      this.launch(entry);
    }
    if (Number.isFinite(nextWake)) {
      this.pumpTimer = setTimeout(() => this.pump(), Math.min(nextWake - nowMs, 2_147_000_000));
      this.pumpTimer.unref();
    }
  }

  private launch(entry: Entry): void {
    const host: RunHost = {
      deps: this.deps,
      store: this.store,
      rpc: this.rpc,
      hitl: this.hitl,
      ledger: this.ledger,
      browsers: this.browsers,
      getTask: (id) => this.entries.get(id)?.task,
      update: (id, mutate) => this.update(id, mutate),
      emit: (id, body) => this.emit(id, body),
    };
    const run = new TaskRun(host, entry.task, { ...(entry.recovery ? { recovery: entry.recovery } : {}), ...(entry.executionPrompt !== undefined ? { prompt: entry.executionPrompt } : {}) });
    entry.run = run;
    entry.recovery = undefined;
    this.update(entry.task.id, (t) => {
      t.status = "running";
      t.startedAt ??= nowIso();
    });
    void this.runEntry(entry, run);
  }

  private async runEntry(entry: Entry, run: TaskRun): Promise<void> {
    const id = entry.task.id;
    try {
      const outcome = await run.execute();
      if (outcome) this.complete(id, outcome);
    } catch (err) {
      this.deps.logger.error("task run crashed", { task: id, error: errorMessage(err) });
      this.complete(id, {
        status: "failed",
        error: errorMessage(err),
        result: { outcome: "failure", summary: errorMessage(err), artifactIds: [], error: errorMessage(err) },
        usage: run.usage,
      });
    } finally {
      entry.run = undefined;
      this.pump();
    }
  }

  private complete(id: string, outcome: RunOutcome): void {
    this.update(id, (t) => {
      t.status = outcome.status;
      t.finishedAt = nowIso();
      t.usage = outcome.usage;
      t.result = outcome.result;
      if (outcome.error) t.error = outcome.error;
      else delete t.error;
      delete t.pendingQuestion;
    });
    this.announceDone(id);
  }

  private announceDone(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    for (const notifier of this.deps.notifiers ?? []) {
      void notifier.notifyDone(this.view(entry.task)).catch((err: unknown) => this.deps.logger.warn("notifier failed", { notifier: notifier.name, error: errorMessage(err) }));
    }
    this.sendWebhook(entry.task, "task.finished");
  }

  private announceQuestion(task: Task, question: Question): void {
    for (const notifier of this.deps.notifiers ?? []) {
      void notifier.notifyQuestion(this.view(task), question).catch((err: unknown) => this.deps.logger.warn("notifier failed", { notifier: notifier.name, error: errorMessage(err) }));
    }
    this.sendWebhook(task, "task.waiting_input", question);
  }

  private sendWebhook(task: Task, event: WebhookEvent, question?: Question): void {
    void this.webhook.send(structuredClone(task), event, question ? { question } : undefined).catch((err: unknown) => this.deps.logger.warn("webhook failed", { error: errorMessage(err) }));
  }
}
