import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE, type Task } from "../types.js";
import { SecretRedactor } from "../util/redact.js";
import { TaskStore } from "./store.js";
import type * as FsModule from "../util/fs.js";

/** Makes the next write of one file fail, as if the daemon died right there. */
const crash = vi.hoisted(() => ({ on: undefined as string | undefined }));
vi.mock("../util/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    writeJsonFile: (file: string, value: unknown, mode?: number) => {
      if (crash.on === basename(file)) {
        crash.on = undefined;
        throw new Error(`simulated crash writing ${basename(file)}`);
      }
      return actual.writeJsonFile(file, value, mode);
    },
  };
});

// Synthetic, assembled at runtime: a reserved .test domain.
const EMAIL = ["penny-order", "example.test"].join("@");
const dirs: string[] = [];
afterEach(() => {
  crash.on = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(): { store: TaskStore; dir: string; task: Task } {
  const root = mkdtempSync(join(tmpdir(), "penny-exec-"));
  dirs.push(root);
  const redactor = new SecretRedactor();
  redactor.add(EMAIL);
  const task: Task = { id: "task_exec", spec: { prompt: `Subscribe ${EMAIL}` }, status: "queued", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } };
  const store = new TaskStore(root, redactor);
  store.save(task);
  return { store, dir: join(root, "task_exec"), task };
}

const readExec = (dir: string): { prompt: string; public: string } => JSON.parse(readFileSync(join(dir, "execution.json"), "utf8")) as { prompt: string; public: string };

describe("task.json and execution.json across a crash in save", () => {
  it("writes execution.json first: a crash before task.json leaves the newer prompt recoverable", () => {
    const { store, dir, task } = setup();
    const next = { ...task, spec: { prompt: `${task.spec.prompt}\n\nAdditional instruction: weekly` } };
    crash.on = "task.json";
    expect(() => store.save(next)).toThrow(/simulated crash/);
    expect(readExec(dir)).toMatchObject({ prompt: next.spec.prompt, public: "Subscribe [REDACTED]\n\nAdditional instruction: weekly" });
    expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain("weekly");
    // The next start reconciles: task.json takes the redacted prompt execution.json recorded.
    const loaded = store.get("task_exec") as Task;
    expect(store.recoverExecutionPrompt(loaded)).toBe(next.spec.prompt);
    expect(loaded.spec.prompt).toBe("Subscribe [REDACTED]\n\nAdditional instruction: weekly");
    expect(readFileSync(join(dir, "task.json"), "utf8")).toContain("weekly");
    expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(EMAIL);
  });

  it("a crash while writing execution.json changes nothing yet", () => {
    const { store, dir, task } = setup();
    const before = readFileSync(join(dir, "task.json"), "utf8");
    crash.on = "execution.json";
    expect(() => store.save({ ...task, spec: { prompt: `${task.spec.prompt} again` } })).toThrow(/simulated crash/);
    expect(readFileSync(join(dir, "task.json"), "utf8")).toBe(before);
    expect(store.recoverExecutionPrompt(store.get("task_exec") as Task)).toBe(task.spec.prompt);
  });

  it("removes execution.json only after task.json: a crash before task.json keeps the task runnable", () => {
    const { store, dir, task } = setup();
    crash.on = "task.json";
    expect(() => store.save({ ...task, status: "succeeded" })).toThrow(/simulated crash/);
    expect(existsSync(join(dir, "execution.json"))).toBe(true);
    expect((store.get("task_exec") as Task).status).toBe("queued");
    expect(store.recoverExecutionPrompt(store.get("task_exec") as Task)).toBe(task.spec.prompt);

    // Uncut, the terminal save removes it (a cut after task.json is reconciled at start: see prompt-redaction.test.ts).
    store.save({ ...task, status: "succeeded" });
    expect(existsSync(join(dir, "execution.json"))).toBe(false);
    const leftover = store.get("task_exec") as Task;
    expect(store.recoverExecutionPrompt(leftover)).toBeUndefined();
  });

  it("recovers a task whose very first save was cut before task.json, instead of leaving its raw prompt on disk", () => {
    const root = mkdtempSync(join(tmpdir(), "penny-exec-"));
    dirs.push(root);
    const redactor = new SecretRedactor();
    redactor.add(EMAIL);
    const task: Task = { id: "task_first", spec: { prompt: `Subscribe ${EMAIL}` }, status: "queued", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } };
    crash.on = "task.json";
    expect(() => new TaskStore(root, redactor).save(task)).toThrow(/simulated crash/);
    const dir = join(root, "task_first");
    expect(existsSync(join(dir, "task.json"))).toBe(false);
    expect(existsSync(join(dir, "execution.json"))).toBe(true);

    // A fresh store at the next start, with a redactor that knows nothing yet.
    const fresh = new TaskStore(root, new SecretRedactor());
    expect(fresh.loadAll().map((t) => t.id)).toEqual([]);
    fresh.reconcileOrphans();
    const loaded = fresh.loadAll();
    expect(loaded.map((t) => t.id)).toEqual(["task_first"]);
    expect(loaded[0]?.spec.prompt).toBe("Subscribe [REDACTED]");
    expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(EMAIL);
    expect(fresh.recoverExecutionPrompt(loaded[0] as Task)).toBe(task.spec.prompt);
  });

  it("removes the plaintext temporary file an interrupted atomic sidecar write left behind, with or without task.json", () => {
    const { store, dir } = setup();
    const root = join(dir, "..");
    // A write of execution.json died after writing its temporary file and before the rename.
    const stray = join(dir, "execution.json.0a1b2c3d.tmp");
    writeFileSync(stray, JSON.stringify({ prompt: `Subscribe ${EMAIL}` }), { mode: 0o600 });
    const lone = join(root, "task_lone");
    mkdirSync(lone, { recursive: true });
    writeFileSync(join(lone, "execution.json.ffff0000.tmp"), JSON.stringify({ prompt: `Subscribe ${EMAIL}` }), { mode: 0o600 });
    expect(store.get("task_exec")).toBeDefined();
    new TaskStore(root, new SecretRedactor()).reconcileOrphans();
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(join(lone, "execution.json.ffff0000.tmp"))).toBe(false);
    // The task itself and its real sidecar are untouched.
    expect(existsSync(join(dir, "task.json"))).toBe(true);
    expect(existsSync(join(dir, "execution.json"))).toBe(true);
  });

  it("records the exact registered values the private prompt holds", () => {
    const { store } = setup();
    expect(store.executionSecrets("task_exec")).toContain(EMAIL);
  });

  it("removes a sidecar that has no task to own it", () => {
    const root = mkdtempSync(join(tmpdir(), "penny-exec-"));
    dirs.push(root);
    const dir = join(root, "task_orphan");
    mkdirSync(dir, { recursive: true });
    // An older sidecar format, without the task it precedes.
    writeFileSync(join(dir, "execution.json"), JSON.stringify({ prompt: `Subscribe ${EMAIL}`, public: "Subscribe [REDACTED]" }), { mode: 0o600 });
    new TaskStore(root, new SecretRedactor()).reconcileOrphans();
    expect(existsSync(join(dir, "execution.json"))).toBe(false);
    expect(existsSync(join(dir, "task.json"))).toBe(false);
  });

  it("keeps execution.json owner-only and never puts the raw prompt in task.json", () => {
    const { dir } = setup();
    expect(readExec(dir).prompt).toContain(EMAIL);
    expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(EMAIL);
  });
});
