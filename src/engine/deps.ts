import type { Config } from "../config/schema.js";
import type { Paths } from "../config/paths.js";
import type { Logger } from "../util/logger.js";
import type {
  BrowserDriver,
  DesktopCapabilities,
  McpServerSpec,
  Notifier,
  Redactor,
  RunnerContext,
  TaskSpec,
  ToolDefinition,
  Vault,
} from "../types.js";
import type { WebhookSender } from "./webhook.js";

/** Everything the browser/desktop module hands the engine for one task. */
export interface BrowserEnvironment {
  driver: BrowserDriver;
  /** MCP servers (agent-browser, agent-desktop, ...) the ACP agent should connect to. */
  mcpServers: McpServerSpec[];
  /** Optional desktop capability report, used for prompt notes. */
  desktop?: DesktopCapabilities;
  /** True when the browser runs without a window. */
  headless?: boolean;
  /** Close the browser and remove per-run files. */
  cleanup(): Promise<void>;
  /**
   * Forget this environment without closing its browser, because a later task's environment on the same
   * browser session has taken it over. Environments without it are never parked.
   */
  detach?(): Promise<void>;
}

interface BrowserFactoryContext {
  taskId: string;
  spec: TaskSpec;
  /** Per-task tools RPC endpoint and bearer token (for the redacting browser proxy). */
  rpc: { endpoint: string; token: string };
  taskDir: string;
  /** Browser session to open or attach to. A task that continues another reuses its session. Defaults to one per task. */
  session?: string;
  /** Writes to the task's event log. */
  log: (level: "info" | "warn", text: string) => void;
}

/**
 * Prepares a task's browser environment. It must not start the browser itself (agent-browser starts it on the
 * first command): the runner frees the profile or takes over a parked browser only after the factory returns.
 */
export type BrowserFactory = (ctx: BrowserFactoryContext) => Promise<BrowserEnvironment>;

export interface RelayCommand {
  command: string;
  args: string[];
}

export interface EngineDeps {
  config: Config;
  paths: Paths;
  vault: Vault;
  redactor: Redactor;
  logger: Logger;
  browserFactory: BrowserFactory;
  /** Extra tools (vault, captcha, payments, ...) contributed by the identity module. */
  identityToolsFactory?: (ctx: RunnerContext) => ToolDefinition[];
  notifiers?: Notifier[];
  fetch?: typeof fetch;
  /** How the ACP agent launches the stdio relay. Defaults to `penny-cua tools-mcp` next to this package. */
  relayCommand?: RelayCommand;
  /** Replaces the default webhook sender (tests). */
  webhook?: WebhookSender;
  now?: () => Date;
  /** Upper bound for a single waitTask call. Defaults to 120 s. */
  maxWaitMs?: number;
  /** Grace period between asking the agent to stop and killing it. Defaults to 4 s. */
  killGraceMs?: number;
  /** While a question waits for a human, touch the browser this often so its idle timeout never closes it. Defaults to 5 min. */
  browserKeepAliveMs?: number;
}
