import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveAgentBrowser } from "../browser/binary.js";
import { leanTools } from "../browser/lean.js";
import type { RunnerContext, TaskSpec, ToolDefinition } from "../types.js";
import { createIdentityTools } from "../identity/tools.js";
import { buildPrompt } from "./prompt.js";
import { createBuiltinTools } from "./tools/builtin.js";
import { toolInfo } from "./tools/rpc-server.js";

/**
 * Everything below is sent to the model on every call of a task, so its size is the fixed
 * token overhead of penny-cua (tokens are estimated as characters / 4). Raise a budget only on purpose.
 */
const tokens = (value: unknown): number => Math.ceil((typeof value === "string" ? value : JSON.stringify(value)).length / 4);

const spec: TaskSpec = { prompt: "Open news.ycombinator.com and return the top 3 titles as JSON" };
const limits = { maxSteps: 60, timeoutSec: 900 };
const ctx = { log: () => undefined, redactor: { add: () => undefined }, vault: { registerRedactions: async () => undefined }, config: { captcha: { providers: [], builtinAttempts: 2 }, payments: { test: false, reportOutcomes: false, approvalTimeoutSec: 1800 } } } as unknown as RunnerContext;

function pennyTools(offer: { vault: boolean; email: boolean; payments: boolean }): ToolDefinition[] {
  const hooks = { onFinish: () => undefined, onProgress: () => undefined, artifactIds: () => [] };
  return [...createBuiltinTools(ctx, spec, hooks), ...createIdentityTools(ctx, undefined, offer)];
}

function overhead(offer: { vault: boolean; email: boolean; payments: boolean }): { tools: number; prompt: number } {
  const list = pennyTools(offer);
  return { tools: tokens(list.map(toolInfo)), prompt: tokens(buildPrompt({ spec, limits, toolNames: list.map((t) => t.name) })) };
}

let upstream: Tool[] = [];
let instructions = "";
let client: Client | undefined;

beforeAll(async () => {
  const bin = resolveAgentBrowser();
  if (!bin) throw new Error("agent-browser is not installed");
  client = new Client({ name: "token-budget", version: "0" });
  await client.connect(new StdioClientTransport({ command: bin.command, args: [...bin.args, "mcp", "--tools", "core"], stderr: "ignore" }));
  upstream = (await client.listTools()).tools;
  instructions = client.getInstructions() ?? "";
});
afterAll(async () => {
  await client?.close();
});

describe("fixed token overhead per model call", () => {
  it("offers a lean browser tool set that is a fraction of the full one", () => {
    const lean = leanTools(upstream);
    const full = tokens(upstream) + tokens(instructions);
    const slim = tokens(lean.tools) + tokens(lean.instructions);
    expect(lean.tools.length).toBeGreaterThanOrEqual(14);
    expect(lean.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["agent_browser_batch", "agent_browser_fill_form"]));
    expect(slim).toBeLessThan(1_300);
    expect(slim).toBeLessThan(full / 4);
  });

  it("keeps penny's own tools and prompt small without a vault", () => {
    const { tools, prompt } = overhead({ vault: false, email: false, payments: false });
    expect(tools).toBeLessThan(950);
    expect(prompt).toBeLessThan(1_050);
  });

  it("stays bounded with a vault and a mailbox", () => {
    const { tools, prompt } = overhead({ vault: true, email: true, payments: true });
    expect(tools).toBeLessThan(2_700);
    expect(prompt).toBeLessThan(1_950);
  });

  it("only teaches skills for tools that are offered", () => {
    const bare = buildPrompt({ spec, limits, toolNames: pennyTools({ vault: false, email: false, payments: false }).map((t) => t.name) });
    expect(bare).not.toContain("vault_search");
    expect(bare).not.toContain("request_payment");
    expect(bare).toContain("solve_captcha");
    const full = buildPrompt({ spec, limits, toolNames: pennyTools({ vault: true, email: true, payments: true }).map((t) => t.name) });
    expect(full).toContain("vault_search");
    expect(full).toContain("request_payment");
    const payOnly = buildPrompt({ spec, limits, toolNames: pennyTools({ vault: false, email: false, payments: true }).map((t) => t.name) });
    expect(payOnly).toContain("request_payment");
    expect(payOnly).not.toContain("vault_search");
  });
});
