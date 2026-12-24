import { existsSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import type { SessionConfigOption, SessionUpdate } from "@agentclientprotocol/sdk";
import type { Config } from "../config/schema.js";
import {
  EMPTY_USAGE,
  type Answer,
  type ArtifactRef,
  type BrowserDriver,
  type NewQuestion,
  type Redactor,
  type RunnerContext,
  type Task,
  type TaskEventBody,
  type TaskResult,
  type TaskStatus,
  type ToolDefinition,
  type Usage,
} from "../types.js";
import { errorMessage } from "../util/errors.js";
import type { Logger } from "../util/logger.js";
import { AcpConnection, AgentProcessError } from "./acp/client.js";
import { VisionHelper } from "../vision/helper.js";
import { domainPolicy, guardScreenshots, policyAllows } from "../browser/domains.js";
import { sanitizeProfileName } from "../browser/launch.js";
import { resolveAgentConfig } from "./acp/presets.js";
import { UsageMeter } from "./acp/usage.js";
import type { BrowserEnvironment, EngineDeps } from "./deps.js";
import type { HitlBroker } from "./hitl.js";
import type { SpendLedger } from "./ledger.js";
import { resumableUrl, type BrowserParking } from "./parking.js";
import { buildPrompt } from "./prompt.js";
import type { TaskStore } from "./store.js";
import { createBuiltinTools } from "./tools/builtin.js";
import { defaultRelayCommand } from "./tools/relay-command.js";
import type { LookAnswer, ToolsRpcServer } from "./tools/rpc-server.js";

/** Terminal outcome of one run; `undefined` from {@link TaskRun.execute} means the run was interrupted by shutdown. */
export interface RunOutcome {
  status: Exclude<TaskStatus, "queued" | "running" | "waiting_input">;
  error?: string;
  result: TaskResult;
  usage: Usage;
}

/** Engine services a run needs. */
export interface RunHost {
  deps: EngineDeps;
  store: TaskStore;
  rpc: ToolsRpcServer;
  hitl: HitlBroker;
  ledger: SpendLedger;
  /** Keeps finished tasks' browsers open for continuations; without it every browser is closed at the end. */
  browsers?: BrowserParking;
  getTask(id: string): Task | undefined;
  update(id: string, mutate: (task: Task) => void): Task;
  emit(id: string, body: TaskEventBody): void;
}

export interface RunOptions {
  recovery?: { unansweredQuestion?: string };
  /** The prompt as written, when the task object holds only the redacted copy (after a daemon restart). */
  prompt?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".csv": "text/csv",
  ".txt": "text/plain",
  ".html": "text/html",
  ".zip": "application/zip",
};
const CHUNK_FLUSH_MS = 1000;
const KEEP_ALIVE_MS = 5 * 60_000;
/** How long the end of a run waits to read the page URL before it parks or closes the browser. */
const LAST_URL_MS = 5_000;
const BLANK_PAGE = /^(|about:blank|about:newtab|chrome:\/\/newtab\/?|chrome-search:\/\/.*)$/i;
const MAX_EVENT_TEXT = 8000;
const FINISH_GRACE_MS = 2500;
const STUCK_PROMPT = (reason: string, withShot: boolean): string =>
  `Your last approach is stuck (${reason}). ${withShot ? "The attached screenshot shows the page now; label N marks element @eN. " : ""}Continue the same task from the current page: take one fresh snapshot, try a different element or a direct URL, and do not repeat the failing action.`;
const HAND_BACK_PROMPT = "Continue the task from the current page. Take one fresh snapshot first.";

/**
 * Reminders for turns that end without finish_task. The count is per stretch of turns without a tool call: any
 * turn that calls a tool resets it, so a long task never runs out of reminders while it makes progress. Every
 * such stretch is still bounded (and every reset costs a tool call, which counts against the step limit).
 */
const NUDGES = [
  "You ended your turn without calling finish_task, so the task is not finished. If you still need information, make your next tool call now; if you have everything, call finish_task with outcome, summary and data (if the task asked for data). Do not answer with text alone.",
  "Your turn ended again without a tool call, so nothing happened. Make the next tool call now (snapshot, click, open, ...), or call finish_task if the task is done or cannot be done. Do not reply with text or reasoning alone.",
  "Final reminder: end this turn with a tool call. Call finish_task now: outcome success with the result, or outcome failure with what stopped you.",
];
/** Sent instead of a nudge when a turn held only reasoning (or nothing): the agent planned a step and stopped before making it. */
const CONTINUE_PROMPT =
  "Your last turn ended with reasoning only and no tool call, so the step you planned did not run. Do not describe the next step: make that tool call now (for example the snapshot you were about to take). Call finish_task only when the task is done or cannot be done.";
/** On this many turns in a row without a tool call, retry at a higher reasoning effort (when escalation applies to the agent). */
const ESCALATE_IDLE_TURNS = 2;

/** What agents print when their plan's usage or rate limit stops them (Claude Code, Command Code, Codex, fx on Vercel Token Pass). */
const USAGE_LIMIT = /\b(?:usage|rate|session|weekly|daily|hourly|5-hour)[ -]limits?\b|\bcredits are used up\b|\blimit (?:reached|exceeded|hit)\b|\bquota (?:exceeded|reached)\b|\bout of (?:credits|tokens)\b|\binsufficient (?:credits|balance|quota)\b/i;

/** The message when `text` is a short usage-limit notice rather than a task result. */
export function usageLimitNotice(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed && trimmed.length <= 600 && USAGE_LIMIT.test(trimmed) ? trimmed : undefined;
}

const limitError = (notice: string): string => `the agent stopped at its plan's usage limit; run the task again once the limit resets (${notice.slice(0, 300)})`;

function isFinishCall(title: string | null | undefined, name: string | null | undefined): boolean {
  return /finish_task/.test(`${title ?? ""} ${name ?? ""}`);
}

function addUsage(base: Usage, extra: Usage): Usage {
  return {
    inputTokens: base.inputTokens + extra.inputTokens,
    outputTokens: base.outputTokens + extra.outputTokens,
    cachedTokens: base.cachedTokens + extra.cachedTokens,
    totalTokens: base.totalTokens + extra.totalTokens,
    costUsd: base.costUsd + extra.costUsd,
    costSource: extra.costSource === "unknown" ? base.costSource : extra.costSource,
    steps: base.steps + extra.steps,
    toolCalls: base.toolCalls + extra.toolCalls,
    turns: (base.turns ?? 0) + extra.turns,
    actions: (base.actions ?? 0) + extra.actions,
    models: Object.entries(extra.models).reduce((all, [name, count]) => ({ ...all, [name]: (all[name] ?? 0) + count }), { ...base.models }),
    visionCalls: (base.visionCalls ?? 0) + extra.visionCalls,
    escalations: (base.escalations ?? 0) + extra.escalations,
  };
}

/**
 * Executes one task: starts the browser environment and the ACP agent, relays tools, enforces
 * step / time / budget caps, and turns the agent's work into a {@link RunOutcome}.
 */
export class TaskRun {
  private readonly taskId: string;
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly redactor: Redactor;
  private readonly meter: UsageMeter;
  private readonly usageBase: Usage;
  private readonly maxSteps: number;
  private readonly timeoutMs: number;
  private readonly budgetUsd: number | undefined;
  private readonly killGraceMs: number;

  private conn: AcpConnection | undefined;
  private env: BrowserEnvironment | undefined;
  private ended: { status: RunOutcome["status"]; error: string } | undefined;
  private finished: TaskResult | undefined;
  private interrupted = false;
  private toolNames: string[] = [];
  private readonly inbox: string[] = [];
  private deadline = 0;
  private deadlineTimer: NodeJS.Timeout | undefined;
  private forceTimer: NodeJS.Timeout | undefined;
  private finishWaiters: Array<() => void> = [];
  private chunk: { role: "agent" | "thought"; text: string } | undefined;
  /** Tool calls and visible agent text in the current prompt turn, to tell a working turn from an idle one. */
  private turnToolCalls = 0;
  private turnSaidText = false;
  private chunkTimer: NodeJS.Timeout | undefined;
  private currentAgentText = "";
  private lastAgentMessage = "";
  private readonly toolInfo = new Map<string, { title: string; kind?: string; status?: string }>();
  private warnedNoUsage = false;
  private agentName = "";
  private taskDir = "";
  private configOptions: SessionConfigOption[] = [];
  private baseModel: string | undefined;
  private currentModel: string | undefined;
  private escalatedUntilStep: number | undefined;
  private switchPlan: { prompt: string; escalate: boolean } | undefined;
  private effortToRestore: string | undefined;
  private escalationsUsed = 0;
  private vision: VisionHelper | undefined;
  private visionAsked = 0;
  private profile = "default";
  private browserSession = "";
  private keepAliveTimer: NodeJS.Timeout | undefined;
  /** The driver for daemon-side captures and tools: screenshots held to the task's allowedDomains. */
  private captureDriver: BrowserDriver | undefined;

  constructor(
    private readonly host: RunHost,
    task: Task,
    private readonly opts: RunOptions = {},
  ) {
    this.taskId = task.id;
    this.redactor = host.deps.redactor;
    this.config = host.deps.config;
    this.logger = host.deps.logger.child({ task: task.id });
    const agent = resolveAgentConfig(this.config, task.agent);
    const runtime = host.store.readRuntime(task.id);
    const resumeFrom = task.spec.resumeFrom ? host.store.readRuntime(task.spec.resumeFrom) : undefined;
    const baseline = this.opts.recovery ? (runtime.sessionCostUsd ?? 0) : resumeFrom?.agent === task.agent ? (resumeFrom.sessionCostUsd ?? 0) : 0;
    this.meter = new UsageMeter(agent.pricing, baseline);
    this.usageBase = this.opts.recovery ? task.usage : { ...EMPTY_USAGE };
    const limits = this.config.limits;
    this.maxSteps = Math.min(task.spec.maxSteps ?? limits.maxSteps, limits.maxSteps);
    this.timeoutMs = Math.min(task.spec.timeoutSec ?? limits.timeoutSec, limits.timeoutSec) * 1000;
    const budgets = [task.spec.budgetUsd, limits.budgetUsd].filter((b): b is number => b !== undefined);
    this.budgetUsd = budgets.length > 0 ? Math.min(...budgets) : undefined;
    this.killGraceMs = host.deps.killGraceMs ?? 4000;
  }

  get usage(): Usage {
    return addUsage(this.usageBase, this.meter.usage);
  }

  /** Queue a user message; it is sent as an extra prompt once the current turn ends. */
  enqueueMessage(text: string): void {
    this.inbox.push(text);
  }

  /** Push the task deadline out by the time spent waiting for a human. */
  extendDeadline(ms: number): void {
    this.deadline += ms;
  }

  /** Stop the run with a terminal status. The first call wins; ignored once finish_task was accepted. */
  terminate(status: RunOutcome["status"], error: string): void {
    if (this.ended || this.finished) return;
    this.ended = { status, error };
    this.host.hitl.cancel(this.taskId, error);
    void this.conn?.cancel();
    this.forceTimer = setTimeout(() => void this.conn?.close(), this.killGraceMs);
    this.forceTimer.unref();
    this.releaseFinishWaiters();
  }

  /** Stop without touching task state (daemon shutdown); the task stays recoverable on disk. */
  interrupt(): void {
    this.interrupted = true;
    this.host.hitl.cancel(this.taskId, "daemon shutting down");
    this.releaseFinishWaiters();
    void this.conn?.close();
  }

  async captureScreenshot(): Promise<string | undefined> {
    const driver = this.captureDriver;
    if (!driver) return undefined;
    const png = await driver.screenshot();
    return (await this.saveArtifact({ name: "question.png", kind: "screenshot", mime: "image/png", data: png })).id;
  }

  async execute(): Promise<RunOutcome | undefined> {
    const { store } = this.host;
    let failure: string | undefined;
    try {
      const daily = this.config.limits.dailyBudgetUsd;
      if (daily !== undefined && this.host.ledger.dailyTotal() >= daily) {
        this.ended = { status: "budget_exceeded", error: `daily budget of $${daily} already used` };
      } else {
        await this.runAgent();
      }
    } catch (err) {
      failure = errorMessage(err);
      this.logger.warn("task run failed", { error: this.redactor.redact(failure) });
    } finally {
      this.clearTimers();
      this.flushChunk();
      await this.shutdownResources();
    }
    if (this.interrupted) return undefined;

    const outcome = this.buildOutcome(failure);
    try {
      await this.writeFinalArtifacts(outcome);
    } catch (err) {
      this.logger.warn("could not write final artifacts", { error: errorMessage(err) });
    }
    const sessionCostUsd = this.meter.sessionCostUsd;
    if (sessionCostUsd !== undefined) store.writeRuntime(this.taskId, { ...store.readRuntime(this.taskId), sessionCostUsd });
    return outcome;
  }

  private async runAgent(): Promise<void> {
    const { deps, store, rpc } = this.host;
    const task = this.requireTask();
    const taskDir = store.ensureDirs(this.taskId);
    const agent = resolveAgentConfig(this.config, task.agent);
    const token = rpc.issueToken(this.taskId, this.redactor);
    this.agentName = agent.name;
    this.taskDir = taskDir;
    rpc.setVisionHooks(this.taskId, { look: (reason, question) => this.look(reason, question), stuck: (reason) => this.onStuck(reason) });
    rpc.setActionListener(this.taskId, (extra) => {
      this.meter.addActions(extra);
      this.host.update(this.taskId, (t) => {
        t.usage = this.usage;
      });
    });

    const log = (level: "info" | "warn", text: string): void => {
      this.logger[level](text);
      this.host.emit(this.taskId, { type: "log", level, text });
    };
    // A continuation (resumeFrom, or a recovered run) on the same profile reuses the browser session it
    // continues, so a browser parked at the end of that task's run is taken over with its tab, URL and page
    // state intact. The engine never runs two tasks on one profile at once, so nothing else holds it now.
    const sourceId = this.opts.recovery ? this.taskId : task.spec.resumeFrom;
    const source = sourceId ? this.host.getTask(sourceId) : undefined;
    const continued = sourceId ? store.readRuntime(sourceId) : undefined;
    this.profile = sanitizeProfileName(task.spec.profile ?? "default");
    const sameProfile = source !== undefined && sanitizeProfileName(source.spec.profile ?? "default") === this.profile;
    this.browserSession = sameProfile && continued?.browserSession ? continued.browserSession : `pc-${this.taskId}`;
    const env = await deps.browserFactory({ taskId: this.taskId, spec: task.spec, rpc: { endpoint: rpc.endpoint, token }, taskDir, session: this.browserSession, log });
    // The factory does not start Chromium (agent-browser starts it on the first command), so the profile is freed
    // or the parked browser handed over only now, against the mode this run's browser really has: a headed run
    // never inherits a headless browser (or the reverse), so ask_human and the captcha fallback describe it right.
    // If the factory threw, a parked browser stays parked and tracked, and is closed when it expires.
    const want = sourceId && sameProfile ? { session: this.browserSession, taskId: sourceId, ...(env.headless !== undefined ? { headless: env.headless } : {}) } : undefined;
    let handover: BrowserEnvironment | undefined;
    try {
      handover = await this.host.browsers?.take(this.profile, want);
    } catch (err) {
      // The profile is still held (a browser that could not be closed): this run must not touch it. The unused
      // environment is discarded without a single browser command (one would start Chromium on that profile),
      // and is never published to cleanup, which would read its URL and park it.
      await env.detach?.().catch(() => undefined);
      throw err;
    }
    this.env = env;
    this.captureDriver = guardScreenshots(env.driver, task.spec.allowedDomains);
    if (handover) {
      await handover.detach?.().catch((err: unknown) => this.logger.debug("parked browser detach failed", { error: errorMessage(err) }));
      log("info", "browser: continuing in the browser the earlier task left open");
    }
    if (this.ended || this.interrupted) return;

    const ctx = this.createContext(taskDir, this.env);
    const hooks = {
      onFinish: (result: TaskResult) => this.acceptFinish(result),
      onProgress: (text: string) => this.setActivity(text),
      artifactIds: () => store.listArtifacts(this.taskId).map((a) => a.id),
    };
    const tools: ToolDefinition[] = [...createBuiltinTools(ctx, task.spec, hooks), ...(deps.identityToolsFactory?.(ctx) ?? [])];
    rpc.setTools(this.taskId, tools);
    this.toolNames = tools.map((t) => t.name);

    const relay = deps.relayCommand ?? defaultRelayCommand();
    const mcpServers = [
      ...this.env.mcpServers,
      { name: "penny", command: relay.command, args: relay.args, env: { PENNY_TOOLS_ENDPOINT: rpc.endpoint, PENNY_TOOLS_TOKEN: token } },
    ];

    const runtime = store.readRuntime(this.taskId);
    const resumeFrom = task.spec.resumeFrom ? store.readRuntime(task.spec.resumeFrom) : undefined;
    const restorable = this.opts.recovery ? runtime : resumeFrom?.agent === task.agent ? resumeFrom : undefined;
    const resume = restorable?.sessionId ? { sessionId: restorable.sessionId, cwd: restorable.sessionCwd ?? taskDir } : undefined;

    const conn = await AcpConnection.open({
      agent,
      cwd: taskDir,
      model: task.spec.model ?? agent.model,
      logger: this.logger,
      redact: (t) => this.redactor.redact(t),
      permission: { policy: agent.permissions, mcpServerNames: mcpServers.map((s) => s.name), taskDir },
      onUpdate: (update) => this.onUpdate(update),
      onPermission: (decision, title) => this.host.emit(this.taskId, { type: "log", level: decision.allow ? "debug" : "warn", text: `permission ${decision.allow ? "granted" : "denied"} for "${title}": ${decision.reason}` }),
      killGraceMs: this.killGraceMs,
    });
    this.conn = conn;
    if (this.ended || this.interrupted) return;

    const session = await conn.startSession({ mcpServers, cwd: taskDir, ...(resume ? { resume } : {}) });
    const restored = session.mode !== "new";
    const caps = conn.capabilities;
    store.writeRuntime(this.taskId, {
      ...runtime,
      sessionId: session.sessionId,
      agent: agent.name,
      sessionCwd: restored && resume ? resume.cwd : taskDir,
      resumable: Boolean(caps.sessionCapabilities?.resume) || (agent.supportsLoadSession ?? caps.loadSession ?? false),
      browserSession: this.browserSession,
    });
    this.host.update(this.taskId, (t) => {
      t.sessionId = session.sessionId;
    });
    this.configOptions = session.configOptions;
    this.baseModel = this.currentModel = task.spec.model ?? agent.model;
    await conn.applyModel(this.baseModel, session.configOptions);
    if (this.ended || this.interrupted) return;

    // Whatever the browser shows when the agent starts must be inside allowedDomains: a taken-over browser, a
    // restored page that now redirects, or a still-running browser of the same session name that a crashed
    // daemon left behind (daemon-side tools such as ask_human screenshots use it directly, outside the proxy).
    await this.keepWithinAllowlist(task.spec);
    if (continued?.lastUrl && !task.spec.startUrl && !this.ended) {
      await this.restorePage(continued.lastUrl, task.spec);
      await this.keepWithinAllowlist(task.spec);
    }
    if (this.ended || this.interrupted) return;

    this.armDeadline();
    const prev = task.spec.resumeFrom ? this.host.getTask(task.spec.resumeFrom) : undefined;
    const firstPrompt = buildPrompt({
      spec: this.opts.prompt !== undefined ? { ...task.spec, prompt: this.opts.prompt } : task.spec,
      limits: { maxSteps: this.maxSteps, timeoutSec: this.timeoutMs / 1000, ...(this.budgetUsd !== undefined ? { budgetUsd: this.budgetUsd } : {}) },
      skillsDir: this.host.deps.paths.skillsDir,
      toolNames: this.toolNames,
      ...(this.env.desktop ? { desktop: this.env.desktop } : {}),
      ...(prev ? { resume: { taskId: prev.id, prompt: prev.spec.prompt, ...(prev.result ? { summary: prev.result.summary } : {}), sessionRestored: restored } } : {}),
      ...(this.opts.recovery ? { recovery: this.opts.recovery } : {}),
    });
    await this.turnLoop(conn, firstPrompt);
  }

  private async turnLoop(conn: AcpConnection, first: string): Promise<void> {
    let prompt = first;
    let images: Buffer[] = [];
    let idleTurns = 0;
    for (;;) {
      const stop = await this.runTurn(conn, prompt, images);
      images = [];
      if (this.ended || this.finished || this.interrupted) return;
      // idleTurns counts turns in a row with no tool call (finish_task does not count: it moves nothing). A turn
      // that worked resets it before anything else, including a model switch or a queued steering message.
      const worked = this.turnToolCalls > 0;
      if (worked) idleTurns = 0;
      if (this.switchPlan) {
        ({ prompt, images } = await this.switchModel(conn, this.switchPlan));
        this.switchPlan = undefined;
        continue;
      }
      if (stop === "end_turn" && this.escalatedUntilStep !== undefined) await this.switchModel(conn, { prompt: HAND_BACK_PROMPT, escalate: false });
      const notice = usageLimitNotice(this.lastAgentMessage);
      if (notice) {
        this.ended = { status: "failed", error: limitError(notice) };
        return;
      }
      if (stop !== "end_turn") {
        this.ended = { status: "failed", error: `agent stopped early (${stop})` };
        return;
      }
      const next = this.inbox.shift();
      if (next) {
        prompt = `Message from the user (new instruction, takes priority): ${next}`;
        continue;
      }
      // A turn that worked and then stopped gets the first reminder without spending any of the idle budget.
      if (!worked) idleTurns += 1;
      const nudge = NUDGES[Math.max(idleTurns - 1, 0)];
      if (!nudge || idleTurns > NUDGES.length) {
        this.ended = {
          status: "failed",
          error: `agent stopped without finishing: it ended its turn without calling finish_task, even after ${NUDGES.length} reminders in a row with no tool call in between`,
        };
        return;
      }
      const reasoningOnly = this.turnToolCalls === 0 && !this.turnSaidText;
      this.host.emit(this.taskId, {
        type: "log",
        level: "info",
        text: worked
          ? "agent ended its turn without finish_task after working; reminding it"
          : `agent ended its turn without finish_task${reasoningOnly ? " (reasoning only, no tool call)" : ""}; reminder ${idleTurns} of ${NUDGES.length} in a row`,
      });
      if (idleTurns === ESCALATE_IDLE_TURNS && this.canEscalate()) {
        ({ prompt, images } = await this.switchModel(conn, { prompt: "your turns ended without a tool call", escalate: true }));
        continue;
      }
      prompt = reasoningOnly && idleTurns > 0 && idleTurns < NUDGES.length ? CONTINUE_PROMPT : nudge;
    }
  }

  /**
   * Bring a continuation back to the page the earlier run stopped on. A browser that was kept open is already
   * there; a fresh one (the parked browser expired, the daemon restarted) opens the saved URL again, so the
   * agent does not start from about:blank. Cookies and logins come back with the profile.
   */
  private async restorePage(lastUrl: string, spec: Task["spec"]): Promise<void> {
    const driver = this.env?.driver;
    if (!driver) return;
    const current = (await driver.url().catch(() => "")).trim();
    if (!BLANK_PAGE.test(current)) return;
    if (!driver.open || !resumableUrl(lastUrl, (t) => this.redactor.redact(t))) return;
    if (!/^https?:\/\//i.test(lastUrl) || !policyAllows(lastUrl, domainPolicy(spec.allowedDomains))) return;
    try {
      await driver.open(lastUrl);
      this.host.emit(this.taskId, { type: "log", level: "info", text: `browser: reopened ${this.redactor.redact(lastUrl).slice(0, 300)}, where the earlier run stopped` });
    } catch (err) {
      this.host.emit(this.taskId, { type: "log", level: "warn", text: `browser: could not reopen the earlier page: ${errorMessage(err)}` });
    }
  }

  /**
   * Before the agent starts, the browser (taken over from an earlier task, or sent to a saved page that may now
   * redirect) must be on a page this task's allowedDomains allow: else it is sent to a blank page, and if that
   * cannot be confirmed the task fails rather than start on a forbidden page (daemon-side tools such as
   * screenshots use this browser directly, outside the proxy's guard).
   */
  private async keepWithinAllowlist(spec: Task["spec"]): Promise<void> {
    const driver = this.env?.driver;
    const domains = domainPolicy(spec.allowedDomains);
    if (!driver || domains === undefined) return;
    if (policyAllows(await driver.url().catch(() => ""), domains)) return;
    await driver.open?.("about:blank").catch(() => undefined);
    if (policyAllows(await driver.url().catch(() => ""), domains)) {
      this.host.emit(this.taskId, { type: "log", level: "info", text: "browser: the page was outside this task's allowedDomains; opened a blank page" });
      return;
    }
    this.ended = { status: "failed", error: "the browser is on a page outside this task's allowedDomains and could not be moved off it" };
  }

  /** Whether a stuck retry at a higher reasoning effort is available now. */
  private canEscalate(): boolean {
    const cfg = this.config.escalation;
    return cfg.enabled && this.agentName === cfg.agent && this.escalatedUntilStep === undefined && !this.switchPlan && this.escalationsUsed < cfg.maxPerTask;
  }

  /** Stop the current prompt so the next one can run under another model; the session and its history carry over. */
  private requestSwitch(plan: NonNullable<TaskRun["switchPlan"]>): void {
    this.switchPlan = plan;
    void this.conn?.cancel();
  }

  private onStuck(reason: string): void {
    if (!this.canEscalate()) return;
    this.requestSwitch({ prompt: reason, escalate: true });
  }

  /**
   * Escalate (stuck: the agent's own model at a higher reasoning effort, with a screenshot) or hand back (the
   * effort and model the task started with). The session and its history carry over either way.
   */
  private async switchModel(conn: AcpConnection, plan: NonNullable<TaskRun["switchPlan"]>): Promise<{ prompt: string; images: Buffer[] }> {
    const cfg = this.config.escalation;
    if (!plan.escalate) {
      try {
        if (this.effortToRestore) await conn.applyEffort(this.effortToRestore, this.configOptions);
        if (cfg.model) await conn.applyModel(this.baseModel, this.configOptions);
        this.currentModel = this.baseModel;
      } catch (err) {
        this.host.emit(this.taskId, { type: "log", level: "warn", text: `switching back failed, staying on ${this.currentModel ?? "the agent default"}: ${errorMessage(err)}` });
      }
      this.effortToRestore = undefined;
      this.escalatedUntilStep = undefined;
      this.host.emit(this.taskId, { type: "log", level: "info", text: "escalation over: back to the normal settings" });
      return { prompt: plan.prompt, images: [] };
    }
    this.escalationsUsed += 1;
    this.meter.escalated();
    this.escalatedUntilStep = this.meter.usage.steps + cfg.steps;
    this.effortToRestore = await conn.applyEffort(cfg.effort, this.configOptions);
    try {
      if (cfg.model) {
        await conn.applyModel(cfg.model, this.configOptions);
        this.currentModel = cfg.model;
      }
    } catch (err) {
      this.host.emit(this.taskId, { type: "log", level: "warn", text: `escalation model failed, staying on ${this.currentModel ?? "the agent default"}: ${errorMessage(err)}` });
    }
    const images: Buffer[] = [];
    try {
      if (this.env && this.config.vision.enabled) {
        images.push(await (this.captureDriver ?? this.env.driver).screenshot({ annotate: true }));
        this.applyUsage(this.meter.visionCall(0));
      }
    } catch (err) {
      this.host.emit(this.taskId, { type: "log", level: "warn", text: `escalation screenshot failed: ${errorMessage(err)}` });
    }
    this.host.emit(this.taskId, { type: "log", level: "info", text: `stuck (${plan.prompt}): retrying with ${this.effortToRestore ? `effort ${cfg.effort}` : "the same settings"}${images.length ? " and a screenshot" : ""} for ${cfg.steps} steps` });
    return { prompt: STUCK_PROMPT(plan.prompt, images.length > 0), images };
  }

  /** Answer the browser proxy's look: a helper model's answer when vision.model is set, else a go-ahead to screenshot for the agent's own model. */
  private async look(reason: string, question: string): Promise<LookAnswer | undefined> {
    const cfg = this.config.vision;
    if (!cfg.enabled || !this.env || this.ended || this.finished || this.visionAsked >= cfg.maxCalls) return undefined;
    if (!cfg.model && reason === "final submit") return undefined;
    this.visionAsked += 1;
    if (!cfg.model) {
      this.applyUsage(this.meter.visionCall(0));
      this.host.emit(this.taskId, { type: "log", level: "info", text: `vision (${reason}): screenshot for ${this.currentModel ?? "the agent"}` });
      return { capture: true };
    }
    try {
      const png = await (this.captureDriver ?? this.env.driver).screenshot({ annotate: true });
      this.vision ??= new VisionHelper({
        agent: resolveAgentConfig(this.config, cfg.agent),
        model: cfg.model,
        cwd: this.taskDir,
        logger: this.logger,
        redact: (t) => this.redactor.redact(t),
        timeoutMs: cfg.timeoutSec * 1000,
      });
      const task = this.requireTask();
      const answer = await this.vision.ask(png, `Task: ${this.redactor.redact(task.spec.prompt).slice(0, 300)}\n${question}`);
      this.host.emit(this.taskId, { type: "log", level: "info", text: `vision (${reason}, ${cfg.model}): ${answer.text.slice(0, 160)}` });
      this.applyUsage(this.meter.visionCall(answer.costUsd));
      return answer.text ? { text: answer.text } : undefined;
    } catch (err) {
      this.host.emit(this.taskId, { type: "log", level: "warn", text: `vision helper failed (${reason}): ${errorMessage(err)}` });
      return undefined;
    }
  }

  private async runTurn(conn: AcpConnection, text: string, images: readonly Buffer[] = []): Promise<string> {
    this.turnToolCalls = 0;
    this.turnSaidText = false;
    const promptPromise = conn.prompt(text, images).then(
      (out) => ({ ok: true as const, out }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const first = await Promise.race([promptPromise, new Promise<"finish">((resolve) => this.finishWaiters.push(() => resolve("finish")))]);
    let settled = first === "finish" ? undefined : first;
    if (!settled) {
      if (this.finished) {
        const grace = await Promise.race([promptPromise, new Promise<undefined>((r) => setTimeout(() => r(undefined), FINISH_GRACE_MS))]);
        if (!grace) await conn.cancel();
        settled = grace ?? (await Promise.race([promptPromise, new Promise<undefined>((r) => setTimeout(() => r(undefined), this.killGraceMs))]));
      } else {
        settled = await promptPromise;
      }
    }
    this.flushChunk();
    this.closeAgentMessage();
    if (!settled) return "cancelled";
    if (!settled.ok) {
      if (this.ended || this.finished || this.interrupted) return "cancelled";
      throw settled.error instanceof Error ? settled.error : new AgentProcessError(errorMessage(settled.error));
    }
    this.applyUsage(this.meter.promptResponse(settled.out.response));
    const spent = this.meter.lastPromptTokens;
    if (spent) this.host.emit(this.taskId, { type: "log", level: "info", text: `agent prompt used ${(spent.input - Math.min(spent.cached, spent.input)).toLocaleString()} input, ${Math.min(spent.cached, spent.input).toLocaleString()} cached, ${spent.output.toLocaleString()} output tokens` });
    return settled.out.stopReason;
  }

  private onUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text") return;
        const role = update.sessionUpdate === "agent_message_chunk" ? "agent" : "thought";
        this.meter.agentText(update.content.text.length);
        if (role === "agent") {
          this.currentAgentText += update.content.text;
          if (update.content.text.trim()) this.turnSaidText = true;
        } else {
          this.closeAgentMessage();
        }
        this.bufferChunk(role, update.content.text);
        return;
      }
      case "tool_call": {
        this.flushChunk();
        this.closeAgentMessage();
        const title = update.title || update.name || "tool";
        if (!isFinishCall(update.title, update.name)) this.turnToolCalls += 1;
        this.toolInfo.set(update.toolCallId, { title, ...(update.kind ? { kind: update.kind } : {}), status: update.status ?? "pending" });
        this.host.emit(this.taskId, { type: "tool_call", id: update.toolCallId, title, ...(update.kind ? { kind: update.kind } : {}), status: update.status ?? "pending" });
        this.setActivity(title);
        if (isFinishCall(update.title, update.name)) return;
        const steps = this.meter.toolCall(update.toolCallId, this.currentModel ?? "default");
        if (this.escalatedUntilStep !== undefined && steps >= this.escalatedUntilStep && !this.switchPlan) this.requestSwitch({ prompt: HAND_BACK_PROMPT, escalate: false });
        if (update.status === "completed" || update.status === "failed") this.meter.toolDone(update.toolCallId);
        this.host.update(this.taskId, (t) => {
          t.usage = this.usage;
        });
        if (steps > this.maxSteps) this.terminate("step_limit", `step limit of ${this.maxSteps} tool calls reached`);
        return;
      }
      case "tool_call_update": {
        const info = this.toolInfo.get(update.toolCallId) ?? { title: update.title ?? update.name ?? "tool" };
        const title = update.title ?? info.title;
        if (update.status === "completed" || update.status === "failed") this.meter.toolDone(update.toolCallId);
        if (update.status && update.status !== info.status) {
          this.toolInfo.set(update.toolCallId, { ...info, title, status: update.status });
          this.host.emit(this.taskId, { type: "tool_call", id: update.toolCallId, title, ...(info.kind ? { kind: info.kind } : {}), status: update.status });
        }
        return;
      }
      case "plan": {
        const text = update.entries.map((e) => `[${e.status}] ${e.content}`).join("; ").slice(0, 1000);
        this.host.emit(this.taskId, { type: "log", level: "debug", text: `plan: ${text}` });
        return;
      }
      case "usage_update":
        this.applyUsage(this.meter.usageUpdate({ used: update.used, size: update.size, cost: update.cost ?? null }));
        return;
      default:
        return;
    }
  }

  private applyUsage(deltaUsd: number): void {
    if (deltaUsd > 0) this.host.ledger.add(deltaUsd);
    const usage = this.usage;
    this.host.update(this.taskId, (t) => {
      t.usage = usage;
    });
    this.host.emit(this.taskId, { type: "usage", usage });
    if (this.budgetUsd !== undefined && usage.costUsd >= this.budgetUsd) {
      this.terminate("budget_exceeded", `task budget of $${this.budgetUsd} reached ($${usage.costUsd.toFixed(4)} spent)`);
      return;
    }
    const daily = this.config.limits.dailyBudgetUsd;
    if (daily !== undefined && this.host.ledger.dailyTotal() >= daily) {
      this.terminate("budget_exceeded", `daily budget of $${daily} reached`);
      return;
    }
    if ((this.budgetUsd !== undefined || daily !== undefined) && !this.meter.hasSignal && !this.warnedNoUsage) {
      this.warnedNoUsage = true;
      this.logger.warn("budget caps cannot be enforced: the agent reports no usage");
    }
  }

  private bufferChunk(role: "agent" | "thought", text: string): void {
    if (this.chunk && this.chunk.role !== role) this.flushChunk();
    this.chunk = { role, text: (this.chunk?.text ?? "") + text };
    this.chunkTimer ??= setTimeout(() => this.flushChunk(), CHUNK_FLUSH_MS);
    this.chunkTimer.unref();
  }

  private closeAgentMessage(): void {
    const text = this.currentAgentText.trim();
    if (text) this.lastAgentMessage = text;
    this.currentAgentText = "";
  }

  private requireTask(): Task {
    const task = this.host.getTask(this.taskId);
    if (!task) throw new Error(`task ${this.taskId} vanished`);
    return task;
  }

  private flushChunk(): void {
    clearTimeout(this.chunkTimer);
    this.chunkTimer = undefined;
    const chunk = this.chunk;
    this.chunk = undefined;
    if (!chunk || !chunk.text.trim()) return;
    this.host.emit(this.taskId, { type: "message", role: chunk.role, text: chunk.text.slice(0, MAX_EVENT_TEXT) });
    if (chunk.role === "agent") this.setActivity(chunk.text.trim().split("\n")[0]?.slice(0, 160) ?? "");
  }

  private setActivity(text: string): void {
    if (!text) return;
    this.host.update(this.taskId, (t) => {
      t.lastActivity = this.redactor.redact(text.slice(0, 200));
    });
  }

  private acceptFinish(result: TaskResult): void {
    if (this.ended || this.finished) return;
    this.finished = result;
    this.releaseFinishWaiters();
  }

  private releaseFinishWaiters(): void {
    const waiters = this.finishWaiters;
    this.finishWaiters = [];
    for (const w of waiters) w();
  }

  private armDeadline(): void {
    this.deadline = Date.now() + this.timeoutMs;
    this.keepBrowserAwake();
    const tick = (): void => {
      if (this.host.hitl.pendingQuestion(this.taskId)) {
        this.deadlineTimer = setTimeout(tick, 1000);
        this.deadlineTimer.unref();
        return;
      }
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) {
        this.terminate("timed_out", `timed out after ${Math.round(this.timeoutMs / 1000)}s of running time`);
        return;
      }
      this.deadlineTimer = setTimeout(tick, Math.min(remaining, 2_147_000_000));
      this.deadlineTimer.unref();
    };
    tick();
  }

  /**
   * While the task is parked on a question, touch the browser every few minutes: agent-browser closes a
   * session's browser after its idle timeout, which would leave the agent on about:blank once the human answers.
   */
  private keepBrowserAwake(): void {
    this.keepAliveTimer = setInterval(() => {
      if (!this.host.hitl.pendingQuestion(this.taskId)) return;
      void this.env?.driver.url().catch((err: unknown) => this.logger.debug("browser keep-alive failed", { error: errorMessage(err) }));
    }, this.host.deps.browserKeepAliveMs ?? KEEP_ALIVE_MS);
    this.keepAliveTimer.unref();
  }

  private clearTimers(): void {
    clearTimeout(this.deadlineTimer);
    clearInterval(this.keepAliveTimer);
    clearTimeout(this.forceTimer);
    clearTimeout(this.chunkTimer);
  }

  private async shutdownResources(): Promise<void> {
    this.host.hitl.cancel(this.taskId, "task finished");
    this.host.rpc.revoke(this.taskId);
    await this.vision?.close();
    await this.conn?.close().catch((err: unknown) => this.logger.debug("agent close failed", { error: errorMessage(err) }));
    const env = this.env;
    if (!env) return;
    const lastUrl = await this.readLastUrl(env);
    if (lastUrl) {
      const keep = resumableUrl(lastUrl, (t) => this.redactor.redact(t));
      const runtime = { ...this.host.store.readRuntime(this.taskId) };
      if (keep) runtime.lastUrl = keep;
      else delete runtime.lastUrl;
      this.host.store.writeRuntime(this.taskId, runtime);
      if (!keep) this.host.emit(this.taskId, { type: "log", level: "info", text: "browser: the last page's address carries credentials, so it is not kept for a continuation" });
    }
    if (this.interrupted || !this.host.browsers) {
      await env.cleanup().catch((err: unknown) => this.logger.warn("browser cleanup failed", { error: errorMessage(err) }));
      return;
    }
    await this.host.browsers.park(this.profile, { taskId: this.taskId, session: this.browserSession, env });
  }

  private async readLastUrl(env: BrowserEnvironment): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const url = await Promise.race([
      env.driver.url().catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LAST_URL_MS);
      }),
    ]);
    clearTimeout(timer);
    const trimmed = url?.trim();
    return trimmed && !BLANK_PAGE.test(trimmed) ? trimmed : undefined;
  }

  private buildOutcome(failure: string | undefined): RunOutcome {
    this.closeAgentMessage();
    const usage = this.usage;
    const artifactIds = this.host.store.listArtifacts(this.taskId).map((a) => a.id);
    const lastText = this.lastAgentMessage.slice(0, 1500);
    if (this.finished) {
      const failed = this.finished.outcome === "failure";
      return {
        status: failed ? "failed" : "succeeded",
        ...(failed ? { error: this.finished.summary } : {}),
        result: this.finished,
        usage,
      };
    }
    const abort = this.ended ?? (failure ? { status: "failed" as const, error: USAGE_LIMIT.test(failure) ? limitError(failure) : failure } : undefined);
    if (abort) {
      const error = this.redactor.redact(abort.error);
      return {
        status: abort.status,
        error,
        result: { outcome: "failure", summary: lastText ? `${error}. Last agent message: ${lastText}` : error, artifactIds, error },
        usage,
      };
    }
    const error = "agent stopped without finishing: it never called finish_task";
    return { status: "failed", error, result: { outcome: "failure", summary: lastText ? `${error}. Last agent message: ${lastText}` : error, artifactIds, error }, usage };
  }

  private async writeFinalArtifacts(outcome: RunOutcome): Promise<void> {
    const { store } = this.host;
    const downloads = join(store.taskDir(this.taskId), "downloads");
    if (existsSync(downloads)) {
      const known = new Set(store.listArtifacts(this.taskId).map((a) => a.path));
      for (const name of readdirSync(downloads)) {
        const rel = `downloads/${name}`;
        if (known.has(rel) || !statSync(join(downloads, name)).isFile()) continue;
        const ref = store.registerFile(this.taskId, rel, "download", MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream");
        this.host.emit(this.taskId, { type: "artifact", artifact: ref });
      }
    }
    const task = this.requireTask();
    const finishedAt = new Date().toISOString();
    const summary = {
      taskId: this.taskId,
      status: outcome.status,
      outcome: outcome.result.outcome,
      summary: outcome.result.summary,
      data: outcome.result.data,
      error: outcome.error,
      artifactIds: outcome.result.artifactIds,
      usage: outcome.usage,
      timing: {
        createdAt: task.createdAt,
        startedAt: task.startedAt,
        finishedAt,
        durationMs: task.startedAt ? Date.parse(finishedAt) - Date.parse(task.startedAt) : undefined,
      },
    };
    const ref = await this.saveArtifact({ name: "summary.json", kind: "summary", mime: "application/json", data: JSON.stringify(summary, null, 2) });
    outcome.result.artifactIds = [...outcome.result.artifactIds, ref.id].filter((id, i, all) => all.indexOf(id) === i);
  }

  private async saveArtifact(input: { name: string; kind: ArtifactRef["kind"]; mime: string; data: Buffer | string }): Promise<ArtifactRef> {
    const ref = this.host.store.saveArtifact(this.taskId, input);
    this.host.emit(this.taskId, { type: "artifact", artifact: ref });
    return ref;
  }

  private createContext(taskDir: string, env: BrowserEnvironment): RunnerContext {
    const { deps, hitl } = this.host;
    return {
      taskId: this.taskId,
      config: this.config,
      vault: deps.vault,
      browser: this.captureDriver ?? env.driver,
      redactor: this.redactor,
      ...(env.headless !== undefined ? { headless: env.headless } : {}),
      ask: (question: NewQuestion, opts?: { signal?: AbortSignal }): Promise<Answer> => hitl.ask(this.taskId, question, opts),
      saveArtifact: (input) => this.saveArtifact(input),
      log: (level, text) => this.host.emit(this.taskId, { type: "log", level, text }),
      taskDir,
    };
  }
}
