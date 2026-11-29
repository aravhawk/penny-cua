import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../tests/helpers/engine-harness.js";
import type { Task } from "../types.js";
import { controlRequest, DaemonNotRunningError } from "./control.js";

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

async function started(...args: Parameters<typeof createHarness>): Promise<{ h: Harness; run: string }> {
  const h = createHarness(...args);
  harnesses.push(h);
  await h.engine.start();
  return { h, run: join(h.home, "run") };
}

describe("control socket", () => {
  it("submits, lists, gets and cancels tasks", async () => {
    const { h, run } = await started({ script: { turns: [[{ hang: true }]] } });
    const created = await controlRequest<Task>(run, "POST", "/tasks", { prompt: "from the socket" });
    expect(created.status).toMatch(/queued|running/);
    expect(created.clientId).toBe("cli");
    expect((await controlRequest<Task[]>(run, "GET", "/tasks?limit=5")).map((t) => t.id)).toEqual([created.id]);
    expect((await controlRequest<Task>(run, "GET", `/tasks/${created.id}`)).spec.prompt).toBe("from the socket");
    await h.engine.waitTask(created.id, { timeoutMs: 1500 });
    const cancelled = await controlRequest<Task>(run, "POST", `/tasks/${created.id}/cancel`, { reason: "enough" });
    expect(cancelled).toMatchObject({ status: "cancelled", error: "enough" });
  });

  it("answers the open question without needing its id", async () => {
    const { h, run } = await started({
      script: { turns: [[{ call: "penny.ask_human", args: { kind: "choice", prompt: "Pick", options: ["x", "y"] } }, { call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] },
    });
    const task = await h.engine.startTask({ prompt: "x" });
    await h.engine.waitTask(task.id, { until: "done_or_question", timeoutMs: 30_000 });
    await expect(controlRequest(run, "POST", `/tasks/${task.id}/answer`, { value: "z" })).rejects.toThrow(/must be one of/);
    const answered = await controlRequest<Task>(run, "POST", `/tasks/${task.id}/answer`, { value: "Y" });
    expect(answered.status).toBe("running");
    expect((await h.engine.waitTask(task.id, { timeoutMs: 30_000 })).status).toBe("succeeded");
    await expect(controlRequest(run, "POST", `/tasks/${task.id}/answer`, { value: "x" })).rejects.toThrow(/no open question/);
  });

  it("sends steering messages and maps errors to HTTP statuses", async () => {
    const { h, run } = await started({ script: { turns: [[{ hang: true }]] } });
    const task = await h.engine.startTask({ prompt: "x" });
    await expect(controlRequest(run, "POST", `/tasks/${task.id}/message`, { text: "hello" })).resolves.toEqual({ ok: true });
    await expect(controlRequest(run, "GET", "/tasks/task_missing")).rejects.toMatchObject({ status: 404 });
    await expect(controlRequest(run, "POST", "/tasks", { prompt: "" })).rejects.toMatchObject({ status: 400, code: "invalid_input" });
    await expect(controlRequest(run, "GET", "/nope")).rejects.toMatchObject({ status: 404 });
    await h.engine.cancelTask(task.id);
  });

  it("reports a missing daemon clearly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nodaemon-"));
    await expect(controlRequest(dir, "GET", "/tasks")).rejects.toBeInstanceOf(DaemonNotRunningError);
    rmSync(dir, { recursive: true, force: true });
  });
});
