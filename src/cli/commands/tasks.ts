import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { Config } from "../../config/schema.js";
import type { Paths } from "../../config/paths.js";
import { controlRequest } from "../../engine/control.js";
import { TaskStore } from "../../engine/store.js";
import { isTerminal, type Task, type TaskEvent, type TaskStatus } from "../../types.js";
import { InvalidInputError } from "../../util/errors.js";
import { sleep } from "../../util/time.js";

/** Lazily resolved configuration (global flags such as --home are parsed after commands are registered). */
export interface TasksCommandContext {
  load(): { config: Config; paths: Paths };
}

const noopRedactor = { add: () => undefined, redact: (t: string) => t, redactValue: <T>(v: T) => v };

function withoutSecret(task: Task): Task {
  const { callbackSecret: _omit, ...spec } = task.spec;
  return { ...task, spec };
}

function age(iso: string): string {
  const secs = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (secs < 90) return `${secs}s`;
  if (secs < 5400) return `${Math.round(secs / 60)}m`;
  return `${Math.round(secs / 3600)}h`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length);
}

function describeEvent(e: TaskEvent): string {
  switch (e.type) {
    case "status":
      return `status -> ${e.status}${e.error ? ` (${e.error})` : ""}`;
    case "message":
      return `${e.role}: ${e.text}`;
    case "tool_call":
      return `tool [${e.status}] ${e.title}`;
    case "question":
      return `QUESTION (${e.question.kind}) ${e.question.prompt} [id ${e.question.id}]`;
    case "answer":
      return `answered ${e.questionId}${e.by ? ` by ${e.by}` : ""}`;
    case "artifact":
      return `artifact ${e.artifact.id} ${e.artifact.name} (${e.artifact.bytes} bytes)`;
    case "usage":
      return `usage $${e.usage.costUsd.toFixed(4)} ${e.usage.totalTokens} tokens ${e.usage.steps} steps ${e.usage.turns} turns`;
    case "log":
      return `${e.level}: ${e.text}`;
  }
}

/**
 * Register `penny-cua tasks list|get|cancel|answer|logs|artifacts`.
 * list/get/logs/artifacts read the task store on disk; cancel and answer need the running daemon and
 * talk to it through the local control socket in the run directory.
 */
export function register(program: Command, ctx: TasksCommandContext): void {
  const tasks = program.command("tasks").description("Inspect and control tasks");
  const store = (): { store: TaskStore; paths: Paths } => {
    const { paths } = ctx.load();
    return { store: new TaskStore(paths.tasksDir, noopRedactor), paths };
  };
  const requireTask = (s: TaskStore, id: string): Task => {
    const task = s.get(id);
    if (!task) throw new Error(`task ${id} not found`);
    return task;
  };

  tasks
    .command("list")
    .description("List tasks, newest first")
    .option("-s, --status <status...>", "filter by status")
    .option("-n, --limit <n>", "maximum rows", "20")
    .option("--json", "print JSON")
    .action((opts: { status?: string[]; limit: string; json?: boolean }) => {
      const limit = Number(opts.limit);
      if (!Number.isInteger(limit) || limit < 0) throw new InvalidInputError("--limit must be a non-negative integer");
      const { store: s } = store();
      const statuses = opts.status as TaskStatus[] | undefined;
      const rows = s
        .loadAll()
        .filter((t) => !statuses || statuses.includes(t.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit);
      if (opts.json) return console.log(JSON.stringify(rows.map(withoutSecret), null, 2));
      if (rows.length === 0) return console.log("No tasks.");
      console.log(`${pad("ID", 18)} ${pad("STATUS", 16)} ${pad("AGE", 6)} ${pad("COST", 9)} PROMPT`);
      for (const t of rows) console.log(`${pad(t.id, 18)} ${pad(t.status, 16)} ${pad(age(t.createdAt), 6)} ${pad(`$${t.usage.costUsd.toFixed(4)}`, 9)} ${t.spec.prompt.replace(/\s+/g, " ").slice(0, 60)}`);
    });

  tasks
    .command("get <id>")
    .description("Show one task")
    .option("--json", "print JSON")
    .action((id: string, opts: { json?: boolean }) => {
      const task = requireTask(store().store, id);
      if (opts.json) return console.log(JSON.stringify(withoutSecret(task), null, 2));
      console.log(`${task.id}  ${task.status}  agent=${task.agent}  cost=$${task.usage.costUsd.toFixed(4)} (${task.usage.costSource})  steps=${task.usage.steps}  turns=${task.usage.turns}  actions=${task.usage.actions}  vision=${task.usage.visionCalls}  escalations=${task.usage.escalations}  models=${Object.entries(task.usage.models).map(([m, n]) => `${m}:${n}`).join(",") || "-"}`);
      console.log(`prompt:   ${task.spec.prompt}`);
      if (task.lastActivity) console.log(`activity: ${task.lastActivity}`);
      if (task.pendingQuestion) console.log(`QUESTION [${task.pendingQuestion.id}] (${task.pendingQuestion.kind}): ${task.pendingQuestion.prompt}`);
      if (task.error) console.log(`error:    ${task.error}`);
      if (task.result) console.log(`result:   [${task.result.outcome}] ${task.result.summary}${task.result.data !== undefined ? `\ndata:     ${JSON.stringify(task.result.data)}` : ""}`);
    });

  tasks
    .command("cancel <id>")
    .description("Cancel a queued or running task (needs the daemon)")
    .option("-r, --reason <text>", "reason recorded on the task")
    .action(async (id: string, opts: { reason?: string }) => {
      const task = await controlRequest<Task>(store().paths.runDir, "POST", `/tasks/${id}/cancel`, { reason: opts.reason });
      console.log(`${task.id} is now ${task.status}`);
    });

  tasks
    .command("answer <id> <value>")
    .description("Answer the open question of a task (needs the daemon)")
    .option("-q, --question <id>", "question id (defaults to the open question)")
    .action(async (id: string, value: string, opts: { question?: string }) => {
      const task = await controlRequest<Task>(store().paths.runDir, "POST", `/tasks/${id}/answer`, { value, questionId: opts.question, by: "cli" });
      console.log(`${task.id} is now ${task.status}`);
    });

  tasks
    .command("logs <id>")
    .description("Print a task's event log")
    .option("-f, --follow", "keep printing until the task finishes")
    .option("--after <seq>", "only events after this sequence number", "0")
    .option("--json", "print JSON lines")
    .action(async (id: string, opts: { follow?: boolean; after: string; json?: boolean }) => {
      const { store: s } = store();
      requireTask(s, id);
      let seq = Number(opts.after) || 0;
      for (;;) {
        for (const event of s.readEvents(id, seq)) {
          seq = event.seq;
          console.log(opts.json ? JSON.stringify(event) : `${event.ts} #${event.seq} ${describeEvent(event)}`);
        }
        if (!opts.follow || isTerminal(requireTask(s, id).status)) {
          if (opts.follow && s.readEvents(id, seq).length > 0) continue;
          return;
        }
        await sleep(500);
      }
    });

  tasks
    .command("artifacts <id>")
    .description("List a task's artifacts, or save one with --save")
    .option("--save <artifactId>", "write this artifact to --out (or the current directory)")
    .option("-o, --out <path>", "destination file")
    .option("--json", "print JSON")
    .action((id: string, opts: { save?: string; out?: string; json?: boolean }) => {
      const { store: s } = store();
      requireTask(s, id);
      if (opts.save) {
        const { ref, bytes } = s.readArtifact(id, opts.save);
        const dest = resolve(opts.out ?? ref.name);
        writeFileSync(dest, bytes);
        return console.log(`wrote ${bytes.length} bytes to ${dest}`);
      }
      const refs = s.listArtifacts(id);
      if (opts.json) return console.log(JSON.stringify(refs, null, 2));
      if (refs.length === 0) return console.log("No artifacts.");
      for (const r of refs) console.log(`${pad(r.id, 18)} ${pad(r.kind, 10)} ${pad(String(r.bytes), 10)} ${r.name}`);
    });
}
