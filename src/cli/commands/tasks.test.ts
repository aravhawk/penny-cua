import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../../../tests/helpers/engine-harness.js";
import { configSchema } from "../../config/schema.js";
import { paths } from "../../config/paths.js";
import { TaskStore } from "../../engine/store.js";
import { EMPTY_USAGE, type Task } from "../../types.js";
import { SecretRedactor } from "../../util/redact.js";
import { register } from "./tasks.js";

let home: string;
let store: TaskStore;
let out: string[];
const harnesses: Harness[] = [];

const task = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({ id, spec: { prompt: `prompt of ${id}`, callbackSecret: "hidden" }, status, agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE, costUsd: 0.5 }, ...extra });

function program(h?: Harness): Command {
  const p = new Command().exitOverride();
  const base = h ? h.home : home;
  register(p, { load: () => ({ config: configSchema.parse({}), paths: paths(base) }) });
  return p;
}
const run = (p: Command, ...args: string[]): Promise<Command> => p.parseAsync(["node", "penny-cua", "tasks", ...args]);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cli-"));
  store = new TaskStore(join(home, "tasks"), new SecretRedactor());
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

describe("tasks list / get", () => {
  it.each(["abc", "-5", "2.5"])("rejects invalid list limit %s", async (value) => {
    await expect(run(program(), "list", "-n", value)).rejects.toThrow("--limit must be a non-negative integer");
  });

  it("honors a zero row limit", async () => {
    store.save(task("task_a", "queued"));
    await run(program(), "list", "-n", "0", "--json");
    expect(out).toEqual(["[]"]);
  });

  it("lists newest first, filters by status and prints JSON", async () => {
    store.save(task("task_old", "succeeded", { createdAt: "2026-01-01T00:00:00.000Z" }));
    store.save(task("task_new", "failed", { createdAt: "2026-02-01T00:00:00.000Z" }));
    await run(program(), "list");
    expect(out[0]).toContain("STATUS");
    expect(out[1]).toContain("task_new");
    expect(out[2]).toContain("task_old");
    out.length = 0;
    await run(program(), "list", "--status", "succeeded", "--json");
    expect((JSON.parse(out.join("")) as Task[]).map((t) => t.id)).toEqual(["task_old"]);
    out.length = 0;
    await run(program(), "list", "-s", "queued");
    expect(out).toEqual(["No tasks."]);
  });

  it("shows task details without the callback secret", async () => {
    store.save(task("task_a", "waiting_input", { lastActivity: "clicking", pendingQuestion: { id: "q1", taskId: "task_a", kind: "code", prompt: "SMS code?", createdAt: "", expiresAt: "" } }));
    await run(program(), "get", "task_a");
    const text = out.join("\n");
    expect(text).toContain("QUESTION [q1] (code): SMS code?");
    expect(text).toContain("activity: clicking");
    out.length = 0;
    await run(program(), "get", "task_a", "--json");
    expect(out.join("")).not.toContain("hidden");
    await expect(run(program(), "get", "task_zzz")).rejects.toThrow(/not found/);
  });
});

describe("tasks logs / artifacts", () => {
  it("prints events, supports --after and --follow until the task is terminal", async () => {
    store.save(task("task_l", "running"));
    store.appendEvent("task_l", { type: "status", status: "running" });
    store.appendEvent("task_l", { type: "tool_call", id: "1", title: "click", status: "completed" });
    await run(program(), "logs", "task_l", "--after", "1");
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("#2 tool [completed] click");
    out.length = 0;
    setTimeout(() => {
      store.appendEvent("task_l", { type: "status", status: "succeeded" });
      store.save(task("task_l", "succeeded"));
    }, 100);
    await run(program(), "logs", "task_l", "--follow", "--json");
    expect(out.map((l) => (JSON.parse(l) as { seq: number }).seq)).toEqual([1, 2, 3]);
  });

  it("lists and saves artifacts", async () => {
    store.save(task("task_x", "succeeded"));
    store.ensureDirs("task_x");
    const ref = store.saveArtifact("task_x", { name: "data.json", kind: "data", mime: "application/json", data: '{"a":1}' });
    await run(program(), "artifacts", "task_x");
    expect(out[0]).toContain("data.json");
    const dest = join(home, "saved.json");
    await run(program(), "artifacts", "task_x", "--save", ref.id, "--out", dest);
    expect(readFileSync(dest, "utf8")).toBe('{"a":1}');
    out.length = 0;
    store.save(task("task_empty", "succeeded"));
    await run(program(), "artifacts", "task_empty");
    expect(out).toEqual(["No artifacts."]);
  });
});

describe("tasks answer / cancel", () => {
  it("talks to the running daemon through the control socket", async () => {
    const h = createHarness({
      script: { turns: [[{ call: "penny.ask_human", args: { kind: "text", prompt: "Order number?" } }, { call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] },
    });
    harnesses.push(h);
    const started = await h.engine.startTask({ prompt: "x" });
    await h.engine.waitTask(started.id, { until: "done_or_question", timeoutMs: 30_000 });
    await run(program(h), "answer", started.id, "A-1234");
    expect(out.at(-1)).toBe(`${started.id} is now running`);
    expect((await h.engine.waitTask(started.id, { timeoutMs: 30_000 })).status).toBe("succeeded");

    const hang = await h.engine.startTask({ prompt: "second" });
    await h.engine.waitTask(hang.id, { timeoutMs: 800 });
    await run(program(h), "cancel", hang.id, "--reason", "no longer needed");
    expect(out.at(-1)).toBe(`${hang.id} is now cancelled`);
  });

  it("explains that the daemon must be running", async () => {
    await expect(run(program(), "cancel", "task_a")).rejects.toThrow(/daemon is not running/);
    await expect(run(program(), "answer", "task_a", "x")).rejects.toThrow(/daemon is not running/);
  });
});
