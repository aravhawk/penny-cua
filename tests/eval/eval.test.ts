import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChrome, resolveAgentBrowser } from "../../src/browser/binary.js";
import { createBrowserFactory } from "../../src/browser/env.js";
import { paths as makePaths, type Paths } from "../../src/config/paths.js";
import { configSchema } from "../../src/config/schema.js";
import { buildPrompt } from "../../src/engine/prompt.js";
import { taskNeedsVision } from "../../src/vision/triggers.js";
import { AGENT_PRESETS } from "../../src/engine/acp/presets.js";
import type { BrowserEnvironment } from "../../src/engine/deps.js";
import { renderPage, TASKS, type EvalTask, type Kind } from "./sites.js";

/**
 * Twenty scripted tasks against local fake sites, driven through the real browser proxy and the real
 * agent-browser. The agent is a fixed script that plans from snapshots the way the prompt tells a
 * model to, so the numbers measure the harness (batching, snapshot diffs, vision triggers, usage
 * accounting), not model quality. A vision trigger puts a real annotated screenshot in the tool result
 * (counted at the area/750 tokens an image costs); the script then plays the model reading it by naming
 * the target from the page, so the numbers say nothing about how accurately DeepSeek reads a screenshot.
 */

const config = configSchema.parse({});
const hasBrowser = Boolean(resolveAgentBrowser() && findChrome(config));
const tokens = (value: unknown): number => Math.ceil((typeof value === "string" ? value : JSON.stringify(value)).length / 4);
const PRICE = AGENT_PRESETS["command-code"]?.pricing ?? { inputPerMTok: 0.3, outputPerMTok: 1.2, cachedPerMTok: 0.006 };

interface Outcome {
  task: EvalTask;
  success: boolean;
  turns: number;
  resultTokens: number;
  inputTokens: number;
  usd: number;
  looks: number;
}

type Call = (name: string, args?: Record<string, unknown>) => Promise<string>;

const refOf = (text: string, role: string, name: string): string => {
  const match = new RegExp(String.raw`- ${role} "${name}[^"]*"[^\n]*?ref=(e\d+)`).exec(text);
  if (!match?.[1]) throw new Error(`no ${role} "${name}" in:\n${text}`);
  return "@" + match[1];
};
const refOfName = (text: string, name: string): string => {
  const match = new RegExp(String.raw`"${name}"[^\n]*?ref=(e\d+)`).exec(text);
  if (!match?.[1]) throw new Error(`no "${name}" in:\n${text}`);
  return "@" + match[1];
};
/** The ref a model would read off the numbered screenshot the page result came with. */
async function visionRef(text: string, target: string | undefined, snapshot: () => Promise<string>): Promise<string> {
  if (!/\[image \d+x\d+\]/.test(text) || !/\[vision:/.test(text)) throw new Error(`no screenshot with the page result:\n${text}`);
  const ref = /ref=(e\d+)/.exec((await snapshot()).split("\n").find((l) => target && l.includes(`id:${target}`)) ?? "")?.[1];
  if (!ref) throw new Error(`no element ${target} on the page`);
  return "@" + ref;
}

/** What a model following the browser skill does for each kind of task: one snapshot per page state, then batch. */
async function solve(task: EvalTask, origin: string, call: Call, snapshot: () => Promise<string>): Promise<void> {
  const url = `${origin}/t/${task.id}`;
  await call("agent_browser_open", { url });
  let page = await call("agent_browser_snapshot");
  if (task.kind === "canvas" || (task.kind === "soup" && task.target)) {
    await call("agent_browser_click", { selector: await visionRef(page, task.target, snapshot) });
    return;
  }
  if (task.id === "s-text") {
    await call("agent_browser_click", { selector: refOfName(page, "Continue") });
    return;
  }
  if (task.kind === "form") {
    if (task.id === "f-banner") await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "button", "Accept cookies") }] });
    const submit = refOf(page, "button", Object.keys(task.fill ?? {}).length > 0 ? submitLabel(task.id) : "");
    await call("agent_browser_fill_form", { fields: task.fill, submit });
    return;
  }
  if (task.steps) {
    for (const [i, fields] of task.steps.entries()) {
      const submit = refOf(page, "button", i === task.steps.length - 1 ? "Finish" : "Next");
      page = await call("agent_browser_fill_form", { fields, submit });
    }
    return;
  }
  if (task.id === "m-pages") {
    page = await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "link", "Next") }] });
    page = await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "link", "Next") }] });
    await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "link", "Item 12") }] });
    return;
  }
  if (task.id === "m-links") {
    page = await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "link", "Shoes") }] });
    page = await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "link", "Runner") }] });
    await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "button", "Add to cart") }] });
    return;
  }
  if (task.id === "m-search") {
    page = await call("agent_browser_fill_form", { fields: task.fill, submit: refOf(page, "button", "Go") });
    await call("agent_browser_batch", { actions: [{ do: "click", ref: refOf(page, "link", "Blue mug") }] });
  }
}

const submitLabel = (id: string): string => ({ "f-contact": "Send", "f-signup": "Register", "f-survey": "Submit survey", "f-long": "Continue", "f-banner": "Subscribe", "f-selects": "Order" })[id] ?? "";

describe.skipIf(!hasBrowser)("eval: twenty scripted tasks through the browser proxy", () => {
  let dir: string;
  let site: Server;
  let rpc: Server;
  let origin: string;
  let rpcUrl: string;
  let paths: Paths;
  let env: BrowserEnvironment;
  let looks = 0;
  const outcomes: Outcome[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "penny-eval-"));
    paths = makePaths(dir);
    site = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const body = renderPage(url.pathname, url.searchParams);
      res.statusCode = body ? 200 : 404;
      res.setHeader("content-type", "text/html");
      res.end(body ?? "not found");
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
    rpc = createServer((req, res) => {
      let raw = "";
      req.on("data", (d: Buffer) => (raw += d.toString()));
      req.on("end", () => {
        void (async () => {
          const body = JSON.parse(raw) as { text?: string; reason?: string };
          res.setHeader("content-type", "application/json");
          if (req.url !== "/look") return res.end(JSON.stringify({ text: body.text ?? "", ok: true }));
          if (body.reason === "final submit") return res.end("{}");
          looks += 1;
          res.end(JSON.stringify({ capture: true }));
        })();
      });
    });
    await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
    rpcUrl = `http://127.0.0.1:${(rpc.address() as { port: number }).port}`;
    const factory = createBrowserFactory(configSchema.parse({ browser: { headless: true, args: process.env["CI"] ? ["--no-sandbox"] : [] } }), paths);
    env = await factory({ taskId: "eval", spec: { prompt: "Pick the seat on the seat map or the colour swatch", desktop: false }, rpc: { endpoint: rpcUrl, token: "t" }, taskDir: dir, log: () => undefined });
  }, 120_000);

  afterAll(async () => {
    await env.cleanup();
    site.close();
    rpc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runTask(task: EvalTask): Promise<Outcome> {
    looks = 0;
    const server = env.mcpServers[0]!;
    const client = new Client({ name: "eval", version: "0" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...server.env, PENNY_TASK_VISUAL: taskNeedsVision(task.prompt) ? "1" : "" } }));
    const fixed = tokens((await client.listTools()).tools) + tokens(buildPrompt({ spec: { prompt: task.prompt }, limits: { maxSteps: 60, timeoutSec: 900 } }));
    const tally = { turns: 0, resultTokens: 0, inputTokens: 0, usd: 0 };
    let history = 0;
    let previousInput = 0;
    const call: Call = async (name, args = {}) => {
      await new Promise((r) => setTimeout(r, 150));
      const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text?: string; data?: string }> };
      let text = result.content.map((c) => c.text ?? "").join("\n");
      let imageTokens = 0;
      for (const part of result.content) {
        if (part.type !== "image" || !part.data) continue;
        const png = Buffer.from(part.data, "base64");
        const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
        imageTokens += Math.ceil((w * h) / 750);
        text += `\n[image ${w}x${h}]`;
      }
      const input = fixed + history;
      const cached = Math.min(previousInput, input);
      const out = tokens({ name, args }) + 20;
      tally.turns += 1;
      tally.resultTokens += tokens(text) + imageTokens;
      tally.inputTokens += input;
      tally.usd += ((input - cached) * PRICE.inputPerMTok + cached * (PRICE.cachedPerMTok ?? PRICE.inputPerMTok) + out * PRICE.outputPerMTok) / 1_000_000;
      previousInput = input + out;
      history += out + tokens(text) + imageTokens;
      return text;
    };
    try {
      await solve(task, origin, call, () => env.driver.snapshot());
      const title = await call("agent_browser_eval", { script: "document.title" });
      return { task, success: title.includes(task.expectTitle), ...tally, looks };
    } catch (err) {
      process.stderr.write(`${task.id}: ${err instanceof Error ? err.message : String(err)}\n`);
      return { task, success: false, ...tally, looks };
    } finally {
      await client.close();
    }
  }

  it("solves every task, and reports success, turns, tokens and estimated dollars", async () => {
    for (const task of TASKS) outcomes.push(await runTask(task));

    const kinds: Kind[] = ["form", "multipage", "canvas", "soup"];
    const row = (label: string, list: Outcome[]): string => {
      const sum = (pick: (o: Outcome) => number): number => list.reduce((n, o) => n + pick(o), 0);
      return `| ${label} | ${list.length} | ${list.filter((o) => o.success).length}/${list.length} | ${(sum((o) => o.turns) / list.length).toFixed(1)} | ${Math.round(sum((o) => o.resultTokens) / list.length)} | ${Math.round(sum((o) => o.inputTokens) / list.length)} | ${(sum((o) => o.usd) / list.length * 1000).toFixed(3)} | ${sum((o) => o.looks)} |`;
    };
    process.stdout.write(
      [
        "",
        "| kind | tasks | success | turns / task | result tokens / task | input tokens / task | est. $ per 1000 tasks | vision calls |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ...kinds.map((k) => row(k, outcomes.filter((o) => o.task.kind === k))),
        row("all", outcomes),
        "",
        "| task | ok | turns | result tokens | input tokens | est. $ | vision |",
        "| --- | :-: | ---: | ---: | ---: | ---: | ---: |",
        ...outcomes.map((o) => `| ${o.task.id} | ${o.success ? "yes" : "NO"} | ${o.turns} | ${o.resultTokens} | ${o.inputTokens} | ${o.usd.toFixed(5)} | ${o.looks} |`),
        "",
      ].join("\n"),
    );
    expect(outcomes.filter((o) => !o.success).map((o) => o.task.id)).toEqual([]);
    expect(outcomes).toHaveLength(20);
  }, 600_000);
});
