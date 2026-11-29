import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ensureDirs } from "../../src/config/load.js";
import { paths } from "../../src/config/paths.js";
import { configSchema, type ConfigInput } from "../../src/config/schema.js";
import { createEngine, type PennyEngine } from "../../src/engine/engine.js";
import type { BrowserEnvironment, EngineDeps } from "../../src/engine/deps.js";
import type { BrowserDriver, Notifier, Task, TaskSpec, ToolDefinition, Vault } from "../../src/types.js";
import { SecretRedactor } from "../../src/util/redact.js";
import { silentLogger } from "../../src/util/logger.js";
import { fakeBrowserMcpSpec } from "./fake-browser-mcp.js";
import { mockAgentConfig, readMockLog, tsxImportUrl, type MockLogEntry, type MockScript } from "./mock-acp-agent.js";

const RELAY_MAIN = join(dirname(fileURLToPath(import.meta.url)), "relay-main.ts");

export class FakeDriver implements BrowserDriver {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }
  async fill(selector: string, text: string): Promise<void> {
    this.record("fill", selector, text);
  }
  async type(selector: string, text: string): Promise<void> {
    this.record("type", selector, text);
  }
  async press(key: string): Promise<void> {
    this.record("press", key);
  }
  async click(selector: string): Promise<void> {
    this.record("click", selector);
  }
  async snapshot(): Promise<string> {
    return "- button [ref=@e1]";
  }
  async screenshot(): Promise<Buffer> {
    return Buffer.from("fake-png");
  }
  async url(): Promise<string> {
    return "https://example.com/";
  }
  async title(): Promise<string> {
    return "Example";
  }
  async evalJs(): Promise<unknown> {
    return null;
  }
  async getText(): Promise<string> {
    return "";
  }
}

export const fakeVault: Vault = {
  unlocked: true,
  list: async () => [],
  preview: async () => undefined,
  add: async () => {
    throw new Error("not implemented");
  },
  update: async () => {
    throw new Error("not implemented");
  },
  remove: async () => false,
  getField: async () => "s3cr3t-pass-123",
  totp: async () => ({ code: "000000", expiresInSec: 30 }),
  generate: () => "generated",
  registerRedactions: async () => undefined,
  lock: () => undefined,
};

/** Identity-style tool used by tests: fills a secret through the driver without ever returning it. */
export function fillSecretTool(driver: BrowserDriver, value = "s3cr3t-pass-123"): ToolDefinition {
  return {
    name: "fill_secret",
    description: "Fill a secret into a field",
    input: { secret_id: z.string(), selector: z.string() },
    async handler(args) {
      await driver.fill(String(args["selector"]), value);
      return { content: [{ type: "text", text: `Filled ${String(args["selector"])} (value: ${value})` }] };
    },
  };
}

export interface HarnessOptions {
  script: MockScript;
  config?: ConfigInput;
  agentExtra?: Record<string, unknown>;
  notifiers?: Notifier[];
  home?: string;
  identityTools?: boolean;
  browserMcp?: boolean;
  deps?: Partial<EngineDeps>;
}

export interface Harness {
  engine: PennyEngine;
  home: string;
  driver: FakeDriver;
  redactor: SecretRedactor;
  logFile: string;
  mockLog(): MockLogEntry[];
  run(spec?: Partial<TaskSpec>): Promise<Task>;
  stop(): Promise<void>;
  cleanup(): void;
}

/** Real engine + real ACP client + real relay, talking to the scriptable mock agent over stdio. */
export function createHarness(opts: HarnessOptions): Harness {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "penny-"));
  const logFile = join(home, "mock-agent.log");
  const script: MockScript = { ...opts.script, logFile };
  const config = configSchema.parse({
    defaultAgent: "mock",
    ...opts.config,
    agents: { mock: mockAgentConfig(script, opts.agentExtra), ...(opts.config?.agents ?? {}) },
    home,
  });
  const p = paths(home);
  ensureDirs(p);
  const driver = new FakeDriver();
  const redactor = new SecretRedactor();
  redactor.add("s3cr3t-pass-123");
  const engine = createEngine({
    config,
    paths: p,
    vault: fakeVault,
    redactor,
    logger: silentLogger,
    browserFactory: async (): Promise<BrowserEnvironment> => ({
      driver,
      mcpServers: opts.browserMcp === false ? [] : [fakeBrowserMcpSpec()],
      cleanup: async () => undefined,
    }),
    ...(opts.identityTools === false ? {} : { identityToolsFactory: (ctx) => [fillSecretTool(ctx.browser)] }),
    ...(opts.notifiers ? { notifiers: opts.notifiers } : {}),
    relayCommand: { command: process.execPath, args: ["--import", tsxImportUrl(), RELAY_MAIN] },
    killGraceMs: 400,
    ...opts.deps,
  });
  return {
    engine,
    home,
    driver,
    redactor,
    logFile,
    mockLog: () => readMockLog(logFile),
    async run(spec = {}) {
      const task = await engine.startTask({ prompt: "Open example.com and report the heading", ...spec });
      return engine.waitTask(task.id, { timeoutMs: 60_000 });
    },
    stop: () => engine.shutdown(),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}
