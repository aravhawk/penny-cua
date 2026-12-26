import { createInterface } from "node:readline/promises";
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { createApp } from "../../app.js";
import { describeWindow, isPeak } from "../../engine/index.js";
import { daemonClient, daemonRunning, type DaemonClient } from "../../engine/control.js";
import { isTerminal, type Question, type Task, type TaskEvent, type TaskSpec } from "../../types.js";
import { errorMessage } from "../../util/errors.js";
import type { LoadedConfig } from "../../config/load.js";
import { createLogger } from "../../util/logger.js";

interface RunOptions {
  agent?: string;
  model?: string;
  url?: string;
  profile?: string;
  maxSteps?: number;
  timeout?: number;
  budget?: number;
  headless?: boolean;
  headed?: boolean;
  desktop?: boolean;
  allowDomain?: string[];
  schema?: string;
  offPeak?: boolean;
  resume?: string;
  json?: boolean;
  quiet?: boolean;
  interactive?: boolean;
}

const num = (v: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`expected a positive number, got "${v}"`);
  return n;
};
const collect = (v: string, prev: string[] = []): string[] => [...prev, v];

function line(event: TaskEvent): string | undefined {
  switch (event.type) {
    case "status":
      return `[${event.status}]${event.error ? ` ${event.error}` : ""}`;
    case "tool_call":
      return event.status === "pending" || event.status === "in_progress" ? undefined : `  · ${event.title}${event.status === "failed" ? " (failed)" : ""}`;
    case "message":
      return event.role === "agent" ? `  ${event.text.replace(/\s+/g, " ").slice(0, 160)}` : undefined;
    case "log":
      return event.level === "warn" || event.level === "error" ? `  ! ${event.text}` : undefined;
    default:
      return undefined;
  }
}

function formatUsage(task: Task): string {
  const u = task.usage;
  const cost = u.costSource === "unknown" ? "cost unknown" : `$${u.costUsd.toFixed(4)}${u.costSource === "estimated" ? " (estimated)" : ""}`;
  const turns = u.turns ? `, ${u.turns} turns, ${(u.actions / u.turns).toFixed(1)} actions/turn` : "";
  const models = Object.entries(u.models).map(([name, steps]) => `${name} ${steps}`).join(", ");
  const extras = [models && `models: ${models}`, u.visionCalls ? `${u.visionCalls} vision calls` : "", u.escalations ? `${u.escalations} escalations` : ""].filter(Boolean).join("; ");
  const split = u.totalTokens > 0 ? ` (${u.inputTokens.toLocaleString()} input, ${u.cachedTokens.toLocaleString()} cached, ${u.outputTokens.toLocaleString()} output)` : "";
  return `${u.totalTokens.toLocaleString()} tokens${split}, ${u.steps} steps${turns}, ${cost}${extras ? `\n  ${extras}` : ""}`;
}

async function askOnTty(q: Question): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const hint = q.options?.length ? ` [${q.options.join(" / ")}]` : q.kind === "approval" || q.kind === "payment" ? " [approved / denied]" : "";
    const label = q.payment ? `${q.prompt}\n  Total: ${q.payment.amount} ${q.payment.currency}${q.payment.merchant ? ` at ${q.payment.merchant}` : ""}${q.payment.approvalUrl ? `\n  Approve in Link: ${q.payment.approvalUrl}` : ""}` : q.prompt;
    return (await rl.question(`\n? ${label}${hint}\n> `)).trim();
  } finally {
    rl.close();
  }
}

export function register(program: Command, load: () => LoadedConfig): void {
  program
    .command("run <prompt...>")
    .description("Run one task and print the result (the quickest way to try penny-cua; uses the background service when it runs)")
    .option("-a, --agent <name>", "ACP agent preset or config key")
    .option("-m, --model <id>", "model override passed to the agent")
    .option("-u, --url <url>", "start page")
    .option("-p, --profile <name>", "persistent browser profile / identity", "default")
    .option("--max-steps <n>", "tool-call cap", num)
    .option("--timeout <sec>", "wall-clock cap in seconds", num)
    .option("--budget <usd>", "spend cap in USD", num)
    .option("--headless", "always run Chromium without a window")
    .option("--headed", "open a window when a desktop session exists (falls back to headless)")
    .option("--no-desktop", "do not offer desktop automation")
    .option("--allow-domain <domain>", "restrict browsing to a domain (repeatable)", collect)
    .option("--schema <file>", "JSON Schema file describing the structured result")
    .option("--off-peak", "defer to the next DeepSeek off-peak window (needs schedule.offPeak.mode=defer)")
    .option("--resume <taskId>", "continue the session of an earlier task")
    .option("--json", "print the final task as JSON on stdout")
    .option("-q, --quiet", "no progress on stderr")
    .option("--no-interactive", "never prompt on the terminal: wait for answers via `penny-cua tasks answer`")
    .action(async (words: string[], o: RunOptions) => {
      const { config, paths } = load();
      // Read the schema before the engine starts: a missing or invalid file must fail without leaving an engine open.
      const outputSchema = o.schema ? (JSON.parse(readFileSync(o.schema, "utf8")) as Record<string, unknown>) : undefined;
      const delegated = await daemonRunning(paths.runDir);
      const app = delegated ? undefined : await createApp({ config, paths, logger: createLogger({ level: "warn" }) });
      const engine: DaemonClient = app?.engine ?? daemonClient(paths.runDir, paths.tasksDir);
      const close = async (): Promise<void> => app?.close();
      const spec: TaskSpec = {
        prompt: words.join(" "),
        agent: o.agent,
        model: o.model,
        startUrl: o.url,
        profile: o.profile,
        maxSteps: o.maxSteps,
        timeoutSec: o.timeout,
        budgetUsd: o.budget,
        headless: o.headless ? true : o.headed ? false : undefined,
        desktop: o.desktop === false ? false : undefined,
        allowedDomains: o.allowDomain,
        scheduleHint: o.offPeak ? "off_peak" : undefined,
        resumeFrom: o.resume,
      };
      if (outputSchema) spec.outputSchema = outputSchema;
      const interactive = o.interactive !== false && Boolean(process.stdin.isTTY);
      const say = (text: string) => {
        if (!o.quiet) process.stderr.write(text + "\n");
      };

      let task: Task;
      try {
        task = await engine.startTask(spec, { clientId: "cli" });
      } catch (err) {
        console.error(`penny-cua: ${errorMessage(err)}`);
        await close();
        process.exitCode = 2;
        return;
      }
      say(`task ${task.id} (agent ${task.agent})${delegated ? ", run by the background service" : ""}`);
      const offPeak = config.schedule.offPeak;
      if (offPeak.mode !== "off" && isPeak(new Date(), offPeak)) say(`note: DeepSeek peak pricing is in effect (${describeWindow(offPeak)})`);

      const abort = new AbortController();
      let cancelling = false;
      process.on("SIGINT", () => {
        if (cancelling) process.exit(130);
        cancelling = true;
        say("cancelling… (Ctrl-C again to force quit)");
        void engine.cancelTask(task.id, "interrupted from the terminal");
      });

      const answered = new Set<string>();
      const pump = (async () => {
        for await (const event of engine.events(task.id, { signal: abort.signal })) {
          const text = line(event);
          if (text) say(text);
          if (event.type === "question" && !answered.has(event.question.id)) {
            answered.add(event.question.id);
            if (!interactive) {
              say(`  ? ${event.question.prompt}\n    answer with: penny-cua tasks answer ${task.id} --question ${event.question.id} <value>`);
              continue;
            }
            const value = await askOnTty(event.question);
            await engine.answerQuestion(task.id, event.question.id, { value, by: "cli" }).catch((e: unknown) => say(`  ! ${errorMessage(e)}`));
          }
        }
      })();

      let final = task;
      while (!isTerminal(final.status)) final = await engine.waitTask(task.id, { timeoutMs: 30_000 });
      abort.abort();
      await pump.catch(() => undefined);
      final = (await engine.getTask(task.id)) ?? final;

      if (o.json) console.log(JSON.stringify(final, null, 2));
      else {
        console.log(final.result?.summary ?? final.error ?? `task ${final.status}`);
        if (final.result?.data !== undefined) console.log(JSON.stringify(final.result.data, null, 2));
      }
      say(`${final.status} · ${formatUsage(final)}`);
      await close();
      process.exitCode = final.status === "succeeded" ? 0 : 1;
    });
}
