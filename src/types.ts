/**
 * Shared contracts. Every module (engine, server, vault/identity, browser/desktop, cli)
 * codes against these types and nothing else across module boundaries.
 * Change them only deliberately: they are the seams between workstreams.
 */
import type { z } from "zod";
import type { Config } from "./config/schema.js";

/* ------------------------------------------------------------------ tasks */

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "budget_exceeded"
  | "step_limit";

export const TERMINAL_STATUSES: readonly TaskStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exceeded",
  "step_limit",
];

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/** What a caller submits. Everything except `prompt` is optional and falls back to config. */
export interface TaskSpec {
  /** Natural-language goal for the computer-use agent. */
  prompt: string;
  /** Key into config.agents. Defaults to config.defaultAgent. */
  agent?: string;
  /** Model override passed to the agent (agent-specific meaning). */
  model?: string;
  /** Page to open first. */
  startUrl?: string;
  /** Persistent browser profile name (per site or identity). Defaults to "default". */
  profile?: string;
  maxSteps?: number;
  timeoutSec?: number;
  /** Per-task budget cap in USD (engine aborts with status budget_exceeded). */
  budgetUsd?: number;
  headless?: boolean;
  /** Restrict navigation to these domains (and their subdomains), enforced by penny-cua's browser proxy. */
  allowedDomains?: string[];
  /** Enable the agent-desktop MCP server for this task (default: config.desktop.enabled). */
  desktop?: boolean;
  /** JSON Schema the final structured `data` should satisfy (passed to the agent as guidance). */
  outputSchema?: Record<string, unknown>;
  /** POSTed (HMAC-signed when callbackSecret is set) when the task reaches a terminal state or needs input. */
  callbackUrl?: string;
  callbackSecret?: string;
  /** Resume: start a new task that continues the ACP session of an earlier task. */
  resumeFrom?: string;
  /** "off_peak": defer start until the DeepSeek off-peak window (policy in config.schedule). */
  scheduleHint?: "now" | "off_peak";
  /** Opaque caller metadata echoed back on the task. */
  metadata?: Record<string, unknown>;
}

export interface Usage {
  /** Input tokens the model read fresh, not counting `cachedTokens`. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache (every model call re-reads the whole context). */
  cachedTokens: number;
  /** inputTokens + cachedTokens + outputTokens. */
  totalTokens: number;
  /** Best-known cost. `costSource` says whether the agent reported it or we estimated it. */
  costUsd: number;
  costSource: "agent" | "estimated" | "unknown";
  /** Tool calls observed (a "step" = one tool call). */
  steps: number;
  toolCalls: number;
  /** Model responses that issued tool calls; calls running at the same time share one turn. */
  turns: number;
  /** Tool calls plus the extra actions run inside batch calls, so actions / turns shows how much each turn gets done. */
  actions: number;
  /** Tool calls made under each model, so an escalation shows up as a second model. */
  models: Record<string, number>;
  /** Vision helper calls. */
  visionCalls: number;
  /** Times a second model took over because the agent was stuck. */
  escalations: number;
}

export const EMPTY_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  costSource: "unknown",
  steps: 0,
  toolCalls: 0,
  turns: 0,
  actions: 0,
  models: {},
  visionCalls: 0,
  escalations: 0,
};

export type QuestionKind =
  /** A code a human has to read from somewhere (SMS, authenticator, email the vault cannot read). */
  | "code"
  /** Something only a person can do: "tap Yes on your phone", passkey prompt, captcha. Answer is done / cannot. */
  | "approval"
  /** Pick one of `options`. */
  | "choice"
  /** Free text (missing information). */
  | "text"
  /** Approval of a purchase; carries `payment`. */
  | "payment";

export interface Question {
  id: string;
  taskId: string;
  kind: QuestionKind;
  /** What the human or calling agent sees. Never contains secret values. */
  prompt: string;
  options?: string[];
  payment?: { amount: string; currency: string; merchant?: string; url?: string; approvalUrl?: string };
  /** Optional artifact id (e.g. a screenshot) to help the human decide. */
  screenshotArtifactId?: string;
  createdAt: string;
  expiresAt: string;
  answeredAt?: string;
  /** Present once answered. `value` is redacted to "[provided]" for kind=code when persisted. */
  answer?: Answer;
}

export interface Answer {
  /** For code/text: the text. For choice: the chosen option. Approval accepts "done" or "cannot". Both approval and payment accept "approved" or "denied". */
  value: string;
  /** Who answered (client id, "telegram:<user>", "cli", ...). */
  by?: string;
}

export type NewQuestion = Pick<Question, "kind" | "prompt" | "options" | "payment"> & {
  timeoutSec?: number;
  /** Attach a fresh screenshot to the question. */
  includeScreenshot?: boolean;
};

export interface ArtifactRef {
  id: string;
  taskId: string;
  name: string;
  kind: "screenshot" | "data" | "file" | "download" | "summary" | "log";
  mime: string;
  bytes: number;
  createdAt: string;
  /** Path relative to the task directory. */
  path: string;
}

export interface TaskResult {
  outcome: "success" | "failure" | "partial";
  /** Human-readable summary (<= ~2k chars). */
  summary: string;
  /** Structured extracted data. */
  data?: unknown;
  /** Artifact ids the agent flagged as relevant. */
  artifactIds: string[];
  error?: string;
}

export interface Task {
  id: string;
  spec: TaskSpec;
  status: TaskStatus;
  agent: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** Earliest start time when deferred to off-peak. */
  notBefore?: string;
  usage: Usage;
  result?: TaskResult;
  pendingQuestion?: Question;
  /** ACP session id (for resume). */
  sessionId?: string;
  /** Failure/abort detail for non-success terminal states. */
  error?: string;
  /** Authenticated client (MCP token name) that created it. */
  clientId?: string;
  /** Last agent activity line, for list views. */
  lastActivity?: string;
}

export interface TaskFilter {
  status?: TaskStatus[];
  clientId?: string;
  limit?: number;
  /** Only tasks created after this ISO timestamp. */
  since?: string;
}

export type TaskEventBody =
  | { type: "status"; status: TaskStatus; error?: string }
  | { type: "message"; role: "agent" | "user" | "thought"; text: string }
  | { type: "tool_call"; id: string; title: string; kind?: string; status: "pending" | "in_progress" | "completed" | "failed" }
  | { type: "question"; question: Question }
  | { type: "answer"; questionId: string; by?: string }
  | { type: "artifact"; artifact: ArtifactRef }
  | { type: "usage"; usage: Usage }
  | { type: "log"; level: "debug" | "info" | "warn" | "error"; text: string };

export type TaskEvent = TaskEventBody & { seq: number; ts: string; taskId: string };

/**
 * The engine: owns task lifecycle. Implemented in src/engine, consumed by src/server and src/cli.
 * All text returned from here has already been through the Redactor.
 */
export interface Engine {
  startTask(spec: TaskSpec, ctx?: { clientId?: string }): Promise<Task>;
  getTask(id: string): Promise<Task | undefined>;
  /**
   * Resolve when the task is terminal (until: "done"), or also when it is waiting_input
   * (until: "done_or_question"). Resolves with the current task on timeout instead of throwing.
   */
  waitTask(id: string, opts?: { timeoutMs?: number; until?: "done" | "done_or_question" }): Promise<Task>;
  /** Steer a running task: delivered to the agent as an additional user prompt. */
  sendMessage(id: string, text: string, ctx?: { clientId?: string }): Promise<void>;
  cancelTask(id: string, reason?: string): Promise<Task>;
  listTasks(filter?: TaskFilter): Promise<Task[]>;
  listArtifacts(id: string): Promise<ArtifactRef[]>;
  readArtifact(id: string, artifactId: string): Promise<{ ref: ArtifactRef; bytes: Buffer }>;
  answerQuestion(taskId: string, questionId: string, answer: Answer): Promise<Task>;
  /** Events with seq > afterSeq, then live ones until the task is terminal or the signal aborts. */
  events(id: string, opts?: { afterSeq?: number; signal?: AbortSignal }): AsyncIterable<TaskEvent>;
  /** Subscribe to every task's events (used by notifiers and webhooks). Returns unsubscribe. */
  subscribe(listener: (event: TaskEvent) => void): () => void;
  /** Stop all agents, flush state. */
  shutdown(): Promise<void>;
}

/* ------------------------------------------------------------- tools host */

export interface ToolResultContent {
  type: "text" | "image";
  text?: string;
  /** base64 for images */
  data?: string;
  mimeType?: string;
}

export interface ToolResult {
  content: ToolResultContent[];
  isError?: boolean;
  /** Structured data in addition to text. */
  structured?: Record<string, unknown>;
}

/**
 * A tool exposed to the ACP agent through penny-cua's own MCP server ("penny").
 * Handlers run inside the penny-cua daemon (they can touch the vault and the browser);
 * the agent only ever sees the ToolResult. Never put a secret value in a ToolResult.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  /** Zod object shape for the arguments. */
  input: z.ZodRawShape;
  handler(args: Record<string, unknown>): Promise<ToolResult>;
}

/** Everything a tool handler may use, scoped to one running task. */
export interface RunnerContext {
  taskId: string;
  config: Config;
  vault: Vault;
  browser: BrowserDriver;
  redactor: Redactor;
  /** Pause the task, ask a human / the calling agent, resume on answer (throws on timeout). */
  ask(question: NewQuestion, opts?: { signal?: AbortSignal }): Promise<Answer>;
  /** Persist an artifact in the task directory and emit an event. */
  saveArtifact(input: { name: string; kind: ArtifactRef["kind"]; mime: string; data: Buffer | string }): Promise<ArtifactRef>;
  /** Free-form audit/log sink for the task. Never log secret values. */
  log(level: "debug" | "info" | "warn" | "error", text: string): void;
  /** Persistent per-task scratchpad directory (downloads land in <taskDir>/downloads). */
  taskDir: string;
  /** True when the browser has no window a person could use (headless), so questions must not point at one. */
  headless?: boolean;
}

/* ------------------------------------------------------------ browser/desktop */

export interface McpServerSpec {
  name: string;
  /** stdio server */
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Direct (agent-bypassing) control of the task's browser session. Used by tools that must
 * type secrets, read the page, or screenshot without the agent seeing the values.
 * Implemented in src/browser by driving the same agent-browser session the agent uses.
 */
export interface BrowserDriver {
  /** Fill `selector` (an @ref from the agent's latest snapshot, or a CSS selector). Secret-safe: never via argv. */
  fill(selector: string, text: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  press(key: string): Promise<void>;
  click(selector: string): Promise<void>;
  /** Accessibility snapshot text with @refs. */
  snapshot(opts?: { interactiveOnly?: boolean }): Promise<string>;
  /** PNG of the page with secret fields blurred; `annotate` numbers interactive elements (label N is ref @eN). */
  screenshot(opts?: { annotate?: boolean }): Promise<Buffer>;
  url(): Promise<string>;
  title(): Promise<string>;
  /** Evaluate JS in the page; returns JSON-serializable value. */
  evalJs(script: string): Promise<unknown>;
  getText(selector: string): Promise<string>;
  /** Open `url` in the current tab (used to bring a resumed task back to the page it left). Optional for test drivers. */
  open?(url: string): Promise<void>;
}

export interface DesktopCapabilities {
  available: boolean;
  platform: NodeJS.Platform;
  /** "wayland" | "x11" | "macos" | "none" */
  session: "wayland" | "x11" | "macos" | "none";
  /** Pixel-level input (mouse move, coordinate clicks, raw keyboard) works. False on Wayland without helpers. */
  pointerInput: boolean;
  /** Semantic click/type via the accessibility tree works. */
  semanticActions: boolean;
  notes: string[];
}

/* ------------------------------------------------------------------ vault */

export type SecretKind = "login" | "totp" | "api_key" | "note" | "generic";

/** Card numbers are never stored any more (payments go through Link). Records from older vaults still load so they can be listed and deleted, and are refused everywhere else. */
export type StoredKind = SecretKind | "card";

/** Field names the vault knows per kind; custom kinds use "generic" with arbitrary fields. */
export const SECRET_FIELDS: Record<SecretKind, readonly string[]> = {
  login: ["username", "password", "url", "totp"],
  totp: ["seed", "issuer", "account"],
  api_key: ["key", "service"],
  note: ["text"],
  generic: [],
};

/** Valid secret field names: lowercase letters, digits and `_`, starting with a letter, at most 64 characters. */
export const FIELD_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export interface SecretInput {
  kind: SecretKind;
  label: string;
  /** Hostname the secret applies to (e.g. "github.com"); used by auto sign-in matching. */
  site?: string;
  fields: Record<string, string>;
  tags?: string[];
}

/** What the agent / MCP clients may see. Never any secret field value. */
export interface SecretPreview {
  id: string;
  kind: StoredKind;
  label: string;
  site?: string;
  /** Field names present (e.g. ["username","password","totp"]). */
  fields: string[];
  /** Masked hints: username shown as "a***@gmail.com", card as "•••• 4242". Never the secret itself. */
  hints: Record<string, string>;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface GenerateOptions {
  length?: number;
  symbols?: boolean;
  /** Passphrase style instead of random characters. */
  passphrase?: boolean;
}

/**
 * Encrypted local vault. `getField` returns plaintext and is for TRUSTED runner code only;
 * it must never be reachable from an MCP tool result, event, artifact, or log.
 */
export interface Vault {
  readonly unlocked: boolean;
  /** Non-interactive unlock (environment passphrase, OS keychain or key file). The daemon's vault never prompts. */
  unlock?(): Promise<void>;
  list(filter?: { kind?: SecretKind; site?: string; query?: string }): Promise<SecretPreview[]>;
  preview(id: string): Promise<SecretPreview | undefined>;
  add(input: SecretInput): Promise<SecretPreview>;
  update(id: string, patch: Partial<Omit<SecretInput, "kind">>): Promise<SecretPreview>;
  remove(id: string): Promise<boolean>;
  /** Trusted: plaintext field value. Throws if missing. */
  getField(id: string, field: string): Promise<string>;
  /** Current TOTP code for a login (field "totp") or a totp secret (field "seed"). */
  totp(id: string, field?: string): Promise<{ code: string; expiresInSec: number }>;
  /** Generate a strong random secret (does not store it). */
  generate(opts?: GenerateOptions): string;
  /** Registers every stored plaintext with the redactor so transcripts/logs never leak it. */
  registerRedactions(redactor: Redactor): Promise<void>;
  lock(): void;
}

/* ---------------------------------------------------------------- redactor */

export interface Redactor {
  /** Register a secret value (also registers common encodings). Values shorter than 4 chars are ignored. */
  add(secret: string): void;
  redact(text: string): string;
  /** Deep-redact any JSON-serializable value. */
  redactValue<T>(value: T): T;
  /** The values, as registered, any of whose registered forms (encoded or not) occur in `text`. */
  matches?(text: string): string[];
}

/* ----------------------------------------------------------------- notifier */

/** Out-of-band human channel (Telegram, Discord). Implemented in src/engine/notifiers. */
export interface Notifier {
  readonly name: string;
  /** Tell the human a task needs input. Return a handle used to correlate replies. */
  notifyQuestion(task: Task, question: Question): Promise<void>;
  notifyDone(task: Task): Promise<void>;
  /** Start listening for replies; call `onAnswer` when the human answers a question. */
  start(onAnswer: (taskId: string, questionId: string, answer: Answer) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}
