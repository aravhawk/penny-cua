import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_USAGE, type Task } from "../types.js";
import { SecretRedactor } from "../util/redact.js";
import { safeFileName, TaskStore } from "./store.js";

let dir: string;
let redactor: SecretRedactor;
let store: TaskStore;

const task = (id: string, extra: Partial<Task> = {}): Task => ({ id, spec: { prompt: "p" }, status: "queued", agent: "a", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE }, ...extra });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "store-"));
  redactor = new SecretRedactor();
  store = new TaskStore(join(dir, "tasks"), redactor);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("TaskStore", () => {
  it("round-trips tasks and lists them oldest first", () => {
    store.save(task("task_b", { createdAt: "2026-01-02T00:00:00.000Z" }));
    store.save(task("task_a", { createdAt: "2026-01-01T00:00:00.000Z" }));
    expect(store.loadAll().map((t) => t.id)).toEqual(["task_a", "task_b"]);
    expect(store.get("task_a")?.status).toBe("queued");
    expect(store.get("../etc")).toBeUndefined();
  });

  it("keeps the callback secret in task.json while redacting other secrets", () => {
    redactor.add("cb-secret-value");
    redactor.add("hunter2");
    store.save(task("task_cb", { spec: { prompt: "log in with hunter2", callbackSecret: "cb-secret-value" } }));
    const loaded = store.get("task_cb");
    expect(loaded?.spec.callbackSecret).toBe("cb-secret-value");
    expect(loaded?.spec.prompt).toBe("log in with [REDACTED]");
  });

  it("skips corrupt task files", () => {
    store.save(task("task_ok"));
    store.ensureDirs("task_bad");
    writeFileSync(join(dir, "tasks", "task_bad", "task.json"), "{nope");
    expect(store.loadAll().map((t) => t.id)).toEqual(["task_ok"]);
  });

  it("assigns increasing event seq numbers and survives a restart", () => {
    store.appendEvent("task_a", { type: "status", status: "queued" });
    store.appendEvent("task_a", { type: "log", level: "info", text: "x" });
    const reopened = new TaskStore(join(dir, "tasks"), redactor);
    expect(reopened.appendEvent("task_a", { type: "log", level: "info", text: "y" }).seq).toBe(3);
    expect(reopened.readEvents("task_a", 1).map((e) => e.seq)).toEqual([2, 3]);
  });

  it.each(['{"seq":2', '{"type":"status","status":"running","seq":2}'])("keeps events appended after an unterminated tail %s", (tail) => {
    const first = store.appendEvent("task_a", { type: "status", status: "queued" });
    appendFileSync(join(store.taskDir("task_a"), "events.jsonl"), tail);
    const reopened = new TaskStore(join(dir, "tasks"), redactor);
    const last = reopened.appendEvent("task_a", { type: "status", status: "failed" });
    const events = reopened.readEvents("task_a");
    expect(events[0]).toEqual(first);
    expect(events.at(-1)).toEqual(last);
    expect(events.map((e) => e.seq)).toEqual(tail.endsWith("}") ? [1, 2, 3] : [1, 2]);
  });

  it("keeps new artifacts readable after an interrupted index append", () => {
    const file = { name: "text.txt", kind: "file", mime: "text/plain", data: "hello" } as const;
    const first = store.saveArtifact("task_a", file);
    appendFileSync(join(store.taskDir("task_a"), "artifacts", "index.jsonl"), '{"id":');
    const reopened = new TaskStore(join(dir, "tasks"), redactor);
    const last = reopened.saveArtifact("task_a", file);
    expect(reopened.listArtifacts("task_a")).toEqual([first, last]);
    expect(reopened.readArtifact("task_a", last.id).bytes.toString()).toBe("hello");
  });

  it("redacts secrets in events, tasks and text artifacts but not binary ones", () => {
    redactor.add("hunter2-secret");
    store.appendEvent("task_a", { type: "message", role: "agent", text: "pw is hunter2-secret" });
    store.save(task("task_a", { lastActivity: "typed hunter2-secret" }));
    expect(readFileSync(join(dir, "tasks", "task_a", "events.jsonl"), "utf8")).not.toContain("hunter2-secret");
    expect(readFileSync(join(dir, "tasks", "task_a", "task.json"), "utf8")).not.toContain("hunter2-secret");
    const text = store.saveArtifact("task_a", { name: "n.txt", kind: "file", mime: "text/plain", data: "x hunter2-secret" });
    expect(store.readArtifact("task_a", text.id).bytes.toString()).toBe("x [REDACTED]");
    const bin = store.saveArtifact("task_a", { name: "s.png", kind: "screenshot", mime: "image/png", data: Buffer.from("hunter2-secret") });
    expect(store.readArtifact("task_a", bin.id).bytes.toString()).toBe("hunter2-secret");
  });

  it("indexes artifacts with sanitized names and refuses paths outside the task dir", () => {
    store.ensureDirs("task_a");
    const ref = store.saveArtifact("task_a", { name: "../../evil name.json", kind: "data", mime: "application/json", data: "{}" });
    expect(ref.name).toBe("evil_name.json");
    expect(ref.path.startsWith("artifacts/")).toBe(true);
    expect(store.listArtifacts("task_a")).toEqual([ref]);
    expect(() => store.registerFile("task_a", "../../task.json", "file", "text/plain")).toThrow(/escapes/);
    expect(() => store.readArtifact("task_a", "art_missing")).toThrow(/not found/);
  });

  it("registers downloaded files", () => {
    store.ensureDirs("task_a");
    writeFileSync(join(dir, "tasks", "task_a", "downloads", "report.pdf"), "pdf");
    const ref = store.registerFile("task_a", "downloads/report.pdf", "download", "application/pdf");
    expect(ref).toMatchObject({ name: "report.pdf", bytes: 3, kind: "download" });
  });

  it("persists runtime state next to the task", () => {
    store.writeRuntime("task_a", { sessionId: "s1", resumable: true });
    expect(store.readRuntime("task_a")).toEqual({ sessionId: "s1", resumable: true });
    expect(store.readRuntime("task_none")).toEqual({});
  });
});

describe("safeFileName", () => {
  it("keeps a safe basename", () => {
    expect(safeFileName("a/b/c d?.txt")).toBe("c_d_.txt");
    expect(safeFileName("...")).toBe("artifact");
  });
});
