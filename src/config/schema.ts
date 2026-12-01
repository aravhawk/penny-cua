import { z } from "zod";
import { isLargeModel } from "./models.js";
import { parseWebUrl } from "./url.js";

/** A host name; a pasted URL is reduced to its host (and port). */
const hostName = z.string().transform((value) => value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, ""));

/** A web address; a bare host such as cc.example.com is accepted and stored as https://cc.example.com. */
const webUrl = (opts: { originOnly?: boolean } = {}) =>
  z.string().transform((value, ctx) => {
    const parsed = parseWebUrl(value, opts);
    if (parsed.ok) return parsed.url;
    ctx.issues.push({ code: "custom", message: parsed.reason, input: value });
    return z.NEVER;
  });

/** A value that is either a literal, an env var reference, or a vault reference. */
const secretRef = z.union([
  z.string(),
  z.object({ env: z.string() }),
  z.object({ vault: z.string(), field: z.string().optional() }),
]);
export type SecretRef = z.infer<typeof secretRef>;

const agentShape = {
  /** Executable that speaks ACP over stdio. */
  command: z.string(),
  args: z.array(z.string()),
  /** Extra env (merged over a minimal allowlisted base env; never inherits PENNY_CUA_* or vault secrets). */
  env: z.record(z.string(), z.string()),
  /** Default model. How it is applied depends on `modelSelect`. */
  model: z.string().optional(),
  /**
   * How to apply a model: "session-config" (ACP session config option / set_model), "env:NAME"
   * (set env var), "arg:--flag" (append CLI flag + value), or "none".
   */
  modelSelect: z.string(),
  /** ACP auth method id to authenticate with when the agent requires it. */
  authMethod: z.string().optional(),
  /** Pricing used to estimate cost when the agent reports tokens but not dollars (USD per million tokens). */
  pricing: z.object({ inputPerMTok: z.number(), outputPerMTok: z.number(), cachedPerMTok: z.number().optional() }).optional(),
  /** Whether the agent supports ACP session/load (resume across processes). Detected at runtime when omitted. */
  supportsLoadSession: z.boolean().optional(),
  /** Permission policy for ACP session/request_permission. Browser/desktop/penny tools are always allowed. */
  permissions: z.enum(["allow-computer-use", "allow-all", "deny-all"]),
  /** Provider family for scheduling hints, e.g. "deepseek". */
  provider: z.string().optional(),
};

export const agentConfig = z.object({
  ...agentShape,
  args: agentShape.args.default([]),
  env: agentShape.env.default({}),
  modelSelect: agentShape.modelSelect.default("session-config"),
  permissions: agentShape.permissions.default("allow-computer-use"),
});
/** A user override of a preset: every field optional and, unlike `agentConfig.partial()`, with no defaults, so unset fields keep the preset's values. */
const agentConfigOverride = z.object(agentShape).partial();
export type AgentConfig = z.infer<typeof agentConfig>;

const limitsConfig = z.object({
  maxConcurrent: z.number().int().min(1).default(1),
  maxQueued: z.number().int().min(1).default(50),
  maxSteps: z.number().int().min(1).default(80),
  timeoutSec: z.number().int().min(10).default(1200),
  /** How long a question waits for a human before the agent is told nobody answered (4 h). The task stays parked, browser open, until then; an agent may ask for longer, never shorter. */
  questionTimeoutSec: z.number().int().min(10).default(14_400),
  /** Per-task default USD cap. Undefined = no cap. */
  budgetUsd: z.number().positive().optional(),
  /** Rolling daily USD cap across all tasks. */
  dailyBudgetUsd: z.number().positive().optional(),
});

const browserConfig = z.object({
  /** "auto": a window only when this user has a live desktop session, else headless. true forces headless; false asks for a window and falls back to headless when none exists. */
  headless: z.union([z.boolean(), z.literal("auto")]).default("auto"),
  /** Chromium/Chrome binary. Auto-detected (chromium, chromium-browser, google-chrome) when omitted; required on arm64 if not on PATH. */
  executablePath: z.string().optional(),
  /** Display for headed mode (e.g. ":0" or Wayland socket handled by the browser). Auto when omitted. */
  display: z.string().optional(),
  /** Stealth/fingerprint-sane defaults: real UA, no automation flags, sane viewport. */
  stealth: z.boolean().default(true),
  userAgent: z.string().optional(),
  viewport: z.object({ width: z.number().int(), height: z.number().int() }).default({ width: 1366, height: 800 }),
  locale: z.string().default("en-US"),
  /** Extra Chromium flags. */
  args: z.array(z.string()).default([]),
  /** Click with a human-like pointer path and timing (agent-browser's `human` mode). */
  humanize: z.boolean().default(true),
  /** "lean": the 17 tools tasks use, with terse descriptions (about an eighth of the token cost of "full"). */
  tools: z.enum(["lean", "full"]).default("lean"),
  /** Longest text result a browser tool hands the agent, in characters (0 = no cap). */
  maxOutputChars: z.number().int().min(0).default(6_000),
  /** Keep a finished task's browser open this long, so resumeFrom continues on the same page (0 closes it at once). */
  parkSec: z.number().int().min(0).default(1800),
  proxy: z.string().optional(),
});

const desktopConfig = z.object({
  /** "auto": enable when agent-desktop is installed and the platform supports it. */
  enabled: z.union([z.boolean(), z.literal("auto")]).default("auto"),
  command: z.string().default("agent-desktop"),
});

const serverConfig = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(8788),
  /** Public origin when behind a tunnel (OAuth metadata, the Host allow-list, client snippets). Any path is dropped. */
  publicUrl: webUrl({ originOnly: true }).optional(),
  /** Take the client IP from CF-Connecting-IP / X-Forwarded-For for rate limiting and lockout. "auto": only from a loopback peer (a local tunnel). */
  trustProxy: z.union([z.boolean(), z.literal("auto")]).default("auto"),
  maxBodyBytes: z.number().int().default(1_048_576),
  /** Hard cap per HTTP request (long-poll tools use their own bounded wait). */
  requestTimeoutMs: z.number().int().default(120_000),
  /** Allowed Origin / Host headers (DNS rebinding protection). Empty = same-host only. */
  allowedHosts: z.array(hostName).default([]),
  rateLimit: z.object({ windowSec: z.number().int().default(60), max: z.number().int().default(120) }).default({ windowSec: 60, max: 120 }),
  lockout: z
    .object({ maxFailures: z.number().int().default(5), windowSec: z.number().int().default(300), lockSec: z.number().int().default(900) })
    .default({ maxFailures: 5, windowSec: 300, lockSec: 900 }),
  /** Default token lifetime in days (0 = no expiry). */
  tokenTtlDays: z.number().int().min(0).default(90),
  oauth: z.object({ enabled: z.boolean().default(false), pairingCodeTtlSec: z.number().int().default(300) }).default({ enabled: false, pairingCodeTtlSec: 300 }),
});

const notifierConfig = z.object({
  telegram: z.object({ botToken: secretRef, chatId: z.union([z.string(), z.number()]).transform(String), allowedUserIds: z.array(z.union([z.string(), z.number()]).transform(String)).default([]) }).optional(),
  discord: z.object({ webhookUrl: secretRef, botToken: secretRef.optional(), channelId: z.string().optional(), allowedUserIds: z.array(z.string()).default([]) }).optional(),
});

const captchaProviderConfig = z.object({
  kind: z.enum(["capsolver", "2captcha", "anticaptcha", "custom"]),
  apiKey: secretRef,
  /** Only for kind=custom: base URL of a CapSolver-compatible API. */
  baseUrl: webUrl().optional(),
});

const captchaConfig = z.object({
  /** Built-in attempt (agent + vision) tries this many times before escalating. */
  builtinAttempts: z.number().int().min(0).default(2),
  providers: z.array(captchaProviderConfig).default([]),
  /** Ask a human when everything else failed. */
  hitlFallback: z.boolean().default(true),
  maxSpendUsd: z.number().positive().optional(),
});

const emailConfig = z.object({
  imap: z
    .object({ host: z.string(), port: z.number().int().default(993), secure: z.boolean().default(true), user: z.string(), password: secretRef, mailbox: z.string().default("INBOX") })
    .optional(),
  gmail: z.object({ clientId: secretRef, clientSecret: secretRef, refreshToken: secretRef, user: z.string().default("me") }).optional(),
});

const paymentsConfig = z.object({
  /** Path of the link-cli binary. Default: penny-cua's own install, else link-cli on PATH. */
  linkCli: z.string().optional(),
  /** Create testmode spend requests: Link returns test cards and nothing is charged. */
  test: z.boolean().default(false),
  /** How long a person has to approve a payment in Link. Link's own window is 30 minutes. */
  /** Tell Link whether a payment worked, was blocked or was abandoned (domain and outcome only). */
  reportOutcomes: z.boolean().default(false),
  approvalTimeoutSec: z.number().int().min(30).max(1800).default(1800),
});

const scheduleConfig = z.object({
  /** DeepSeek peak windows are 01-04 and 06-10 UTC on weekdays; off-peak is cheaper. */
  offPeak: z
    .object({
      /** "hint": only report/advise; "defer": tasks with scheduleHint=off_peak wait for the window. */
      mode: z.enum(["off", "hint", "defer"]).default("hint"),
      peakWindowsUtc: z.array(z.object({ startHour: z.number().int(), endHour: z.number().int() })).default([
        { startHour: 1, endHour: 4 },
        { startHour: 6, endHour: 10 },
      ]),
      peakWeekdaysOnly: z.boolean().default(true),
      /** Max deferral. */
      maxDelaySec: z.number().int().default(6 * 3600),
    })
    .default({ mode: "hint", peakWindowsUtc: [{ startHour: 1, endHour: 4 }, { startHour: 6, endHour: 10 }], peakWeekdaysOnly: true, maxDelaySec: 6 * 3600 }),
  /** Recurring tasks (5-field cron, evaluated in `timezone`). Only run while `serve` is running. */
  cron: z
    .array(z.object({ name: z.string(), cron: z.string(), timezone: z.string().default("UTC"), task: z.object({ prompt: z.string() }).passthrough(), enabled: z.boolean().default(true) }))
    .default([]),
});

const updateConfig = z.object({
  /** "stable": the newest release (npm latest, or the newest v* tag for a git checkout). "edge": the newest commit or pre-release. */
  channel: z.enum(["stable", "edge"]).default("stable"),
  /** Stay on this version (npm) or tag, branch or commit (git). */
  pin: z.string().optional(),
  intervalHours: z.number().min(1).default(24),
  /** "require" refuses releases whose signature or provenance cannot be verified; "auto" refuses only the ones that fail verification. */
  verify: z.enum(["auto", "require"]).default("auto"),
});

const callbackConfig = z.object({
  /** Default webhook for tasks without callbackUrl. */
  url: webUrl().optional(),
  secret: secretRef.optional(),
  timeoutMs: z.number().int().default(10_000),
  retries: z.number().int().default(3),
  /** Hostnames exempt from the SSRF private-address guard (e.g. an internal webhook receiver). */
  allowedHosts: z.array(hostName).default([]),
});

const notLarge = (what: string) => (model: string, ctx: z.RefinementCtx): void => {
  if (isLargeModel(model)) ctx.addIssue({ code: "custom", message: `${what} must be a small model: "${model}" is too large to use as a helper or escalation target` });
};

const visionConfig = z.object({
  /** On rule triggers (a visual task, an empty accessibility tree, a stuck agent, a final submit) put an annotated screenshot in front of the agent's own model. */
  enabled: z.boolean().default(true),
  /** Longest side, in pixels, of the first screenshot; a second look at the same page state is sent at full size. */
  lowPx: z.number().int().min(128).default(512),
  /** Most screenshots one task may ask for. */
  maxCalls: z.number().int().min(0).default(6),
  /** Optional: ask this model in its own session instead of the agent's own (for example z-ai/glm-5.3-flash). Never a large model. */
  model: z.string().superRefine(notLarge("vision.model")).optional(),
  /** The ACP agent that serves vision.model. */
  agent: z.string().default("command-code"),
  timeoutSec: z.number().int().min(5).default(60),
});

const escalationConfig = z.object({
  /** When the agent is stuck, retry with its own model at a higher reasoning effort, with a screenshot and a failure summary, then go back. */
  enabled: z.boolean().default(true),
  /** Escalation applies only while this agent drives the task. */
  agent: z.string().default("command-code"),
  /** Reasoning effort for the retry; the session's own effort comes back afterwards. */
  effort: z.string().default("max"),
  /** Optional: also switch to this model for the retry (for example z-ai/glm-5.3-flash). Never a large model. */
  model: z.string().superRefine(notLarge("escalation.model")).optional(),
  /** Tool calls the retry gets before the normal settings come back. */
  steps: z.number().int().min(1).default(8),
  /** Most escalations one task may use. */
  maxPerTask: z.number().int().min(0).default(2),
});

export const configSchema = z.object({
  defaultAgent: z.string().default("command-code"),
  /** Merged over built-in presets (src/engine/acp/presets.ts). */
  agents: z.record(z.string(), agentConfigOverride).default({}),
  limits: limitsConfig.default(limitsConfig.parse({})),
  browser: browserConfig.default(browserConfig.parse({})),
  vision: visionConfig.default(visionConfig.parse({})),
  escalation: escalationConfig.default(escalationConfig.parse({})),
  desktop: desktopConfig.default(desktopConfig.parse({})),
  server: serverConfig.default(serverConfig.parse({})),
  notifiers: notifierConfig.default({}),
  captcha: captchaConfig.default(captchaConfig.parse({})),
  email: emailConfig.default({}),
  payments: paymentsConfig.default(paymentsConfig.parse({})),
  schedule: scheduleConfig.default(scheduleConfig.parse({})),
  callbacks: callbackConfig.default(callbackConfig.parse({})),
  /** The daemon updates itself between tasks and restarts. Set false to update by hand with `penny-cua update`. */
  autoUpdate: z.boolean().default(true),
  update: updateConfig.default(updateConfig.parse({})),
  /** Where state lives. Env PENNY_CUA_HOME overrides. */
  home: z.string().optional(),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Config = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;
