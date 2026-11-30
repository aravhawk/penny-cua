import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema, type ConfigInput } from "../../src/config/schema.js";
import type { Answer, BrowserDriver, NewQuestion, RunnerContext, ToolDefinition, ToolResult } from "../../src/types.js";
import { QuestionCancelledError } from "../../src/engine/hitl.js";
import { SecretRedactor } from "../../src/util/redact.js";
import { createVault, type FileVault } from "../../src/vault/vault.js";

export interface DriverCall {
  method: string;
  args: unknown[];
}

/** BrowserDriver that records every call and answers page queries from a script table. */
export class RecordingDriver implements BrowserDriver {
  calls: DriverCall[] = [];
  pageUrl = "https://github.com/login";
  /** selector -> element description returned by the inspect script; missing selectors are "not found". */
  elements = new Map<string, { tag: string; type?: string; disabled?: boolean }>();
  /** Override for any evalJs script; return undefined to fall through to built-in answers. */
  onEval: (script: string) => unknown = () => undefined;
  texts = new Map<string, string>();
  fillError: Error | undefined;

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }
  callsTo(method: string): unknown[][] {
    return this.calls.filter((c) => c.method === method).map((c) => c.args);
  }
  allowInputs(...selectors: string[]): this {
    for (const s of selectors) this.elements.set(s, { tag: "input", type: "text" });
    return this;
  }

  async fill(selector: string, text: string): Promise<void> {
    this.record("fill", selector, text);
    if (this.fillError) throw this.fillError;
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
    return "snapshot";
  }
  async screenshot(): Promise<Buffer> {
    return Buffer.from("png");
  }
  async url(): Promise<string> {
    return this.pageUrl;
  }
  async title(): Promise<string> {
    return "Test page";
  }
  async evalJs(script: string): Promise<unknown> {
    this.record("evalJs", script.slice(0, 40));
    const custom = this.onEval(script);
    if (custom !== undefined) return custom;
    const m = /document\.querySelector\(("(?:[^"\\]|\\.)*")\)/.exec(script);
    if (m && script.includes("let el;")) {
      const el = this.elements.get(JSON.parse(m[1] as string) as string);
      return el ? { found: true, tag: el.tag, type: el.type ?? "", editable: false, disabled: el.disabled ?? false } : { found: false };
    }
    return undefined;
  }
  async getText(selector: string): Promise<string> {
    this.record("getText", selector);
    return this.texts.get(selector) ?? "";
  }
}

export interface TestContext {
  ctx: RunnerContext;
  vault: FileVault;
  driver: RecordingDriver;
  redactor: SecretRedactor;
  logs: string[];
  asks: NewQuestion[];
  answers: Answer[];
  /** Questions asked with an abort signal stay open until reply() or the tool withdraws them. */
  held(): NewQuestion[];
  /** Questions the code under test withdrew. */
  withdrawn: NewQuestion[];
  reply(value: string): void;
  tool(name: string): ToolDefinition;
  run(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** Every string the agent, the logs or a human could have seen so far. */
  observed(): string;
  cleanup(): void;
}

export async function makeTestContext(config: ConfigInput = {}, tools?: (ctx: RunnerContext) => ToolDefinition[]): Promise<TestContext> {
  const dir = mkdtempSync(join(tmpdir(), "penny-identity-"));
  const vault = createVault({ file: join(dir, "vault.json"), kdf: { opslimit: 1, memlimit: 8 * 1024 * 1024 }, env: {}, keychain: false, warn: () => {} });
  await vault.init({ type: "keyfile" });
  const driver = new RecordingDriver();
  const redactor = new SecretRedactor();
  const logs: string[] = [];
  const asks: NewQuestion[] = [];
  const answers: Answer[] = [];
  const results: string[] = [];
  const open: Array<{ question: NewQuestion; resolve(answer: Answer): void }> = [];
  const withdrawn: NewQuestion[] = [];
  const ctx: RunnerContext = {
    taskId: "task_test",
    config: configSchema.parse(config),
    vault,
    browser: driver,
    redactor,
    ask: async (q: NewQuestion, opts?: { signal?: AbortSignal }) => {
      asks.push(q);
      if (opts?.signal) {
        const signal = opts.signal;
        return new Promise<Answer>((resolve, reject) => {
          const entry = { question: q, resolve };
          open.push(entry);
          signal.addEventListener(
            "abort",
            () => {
              open.splice(open.indexOf(entry), 1);
              withdrawn.push(q);
              reject(new QuestionCancelledError("question withdrawn"));
            },
            { once: true },
          );
        });
      }
      const answer = answers.shift();
      if (!answer) throw new Error("no answer queued");
      return answer;
    },
    saveArtifact: async () => {
      throw new Error("unexpected artifact");
    },
    log: (_level, text) => void logs.push(text),
    taskDir: dir,
  };
  const factory = tools ?? (() => []);
  let defs: ToolDefinition[] | undefined;
  const load = () => (defs ??= factory(ctx));
  const tool = (name: string): ToolDefinition => {
    const found = load().find((t) => t.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };
  return {
    ctx,
    vault,
    driver,
    redactor,
    logs,
    asks,
    answers,
    held: () => open.map((o) => o.question),
    withdrawn,
    reply(value) {
      const entry = open.shift();
      if (!entry) throw new Error("no open question");
      entry.resolve({ value });
    },
    tool,
    async run(name, args) {
      const result = await tool(name).handler(args);
      results.push(JSON.stringify(result));
      return result;
    },
    observed: () => [...results, ...logs, ...asks.map((q) => JSON.stringify(q))].join("\n"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export const textOf = (result: ToolResult): string => result.content.map((c) => c.text ?? "").join("\n");
