import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../tests/helpers/engine-harness.js";
import { SecretRedactor } from "../util/redact.js";
import { TaskStore } from "./store.js";

/**
 * get_task / list_tasks show an email that is also a vault value as [REDACTED]. That masking is for the API only:
 * the agent working the task must get the prompt as written, or it cannot type the address.
 */
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

// Synthetic, assembled at runtime: a reserved .test domain, never a real mailbox.
const EMAIL = ["penny-signup", "example.test"].join("@");

describe("prompt redaction", () => {
  it("redacts the email in get_task and list_tasks, but sends the running agent the unredacted prompt", async () => {
    const h = createHarness({ script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "signed up" } }]] } });
    harnesses.push(h);
    h.redactor.add(EMAIL);
    const prompt = `Sign up for the newsletter with ${EMAIL}`;
    const done = await h.run({ prompt });
    expect(done.status).toBe("succeeded");

    const got = await h.engine.getTask(done.id);
    expect(got?.spec.prompt).toBe("Sign up for the newsletter with [REDACTED]");
    const listed = await h.engine.listTasks();
    expect(listed.find((t) => t.id === done.id)?.spec.prompt).toBe("Sign up for the newsletter with [REDACTED]");
    expect(JSON.stringify([got, listed])).not.toContain(EMAIL);

    const sent = h.mockLog().find((e) => e.type === "prompt");
    expect(String(sent?.["text"])).toContain(prompt);
  });

  it("also keeps the email in a steering message the agent receives while the task is queued", async () => {
    const h = createHarness({ config: { limits: { maxConcurrent: 1 } }, script: { turns: [[{ sleep: 1500 }, { call: "penny.finish_task", args: { outcome: "success", summary: "a" } }], [{ call: "penny.finish_task", args: { outcome: "success", summary: "b" } }]] } });
    harnesses.push(h);
    h.redactor.add(EMAIL);
    const first = await h.engine.startTask({ prompt: "First task" });
    const second = await h.engine.startTask({ prompt: "Second task" });
    await h.engine.sendMessage(second.id, `Use ${EMAIL} for the account`);
    expect((await h.engine.getTask(second.id))?.spec.prompt).toContain("Use [REDACTED] for the account");
    await h.engine.waitTask(first.id, { timeoutMs: 30_000 });
    expect((await h.engine.waitTask(second.id, { timeoutMs: 30_000 })).status).toBe("succeeded");
    const prompts = h.mockLog().filter((e) => e.type === "prompt").map((e) => String(e["text"]));
    expect(prompts.some((p) => p.includes(`Use ${EMAIL} for the account`))).toBe(true);
  });

  it("still sends the running agent the unredacted prompt when the daemon restarts before the task is dispatched", async () => {
    const first = createHarness({ config: { limits: { maxConcurrent: 1 } }, script: { turns: [[{ hang: true }]] } });
    harnesses.push(first);
    first.redactor.add(EMAIL);
    const blocker = await first.engine.startTask({ prompt: "Blocking task" });
    await first.engine.waitTask(blocker.id, { timeoutMs: 1_500 });
    const queued = await first.engine.startTask({ prompt: `Second task: subscribe ${EMAIL}` });
    expect(queued.status).toBe("queued");
    await first.engine.shutdown();

    const dir = join(first.home, "tasks", queued.id);
    expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(EMAIL);
    expect(statSync(join(dir, "execution.json")).mode & 0o077).toBe(0);
    // What the CLI reads from disk (no daemon, no redactor) is still the redacted copy.
    expect(new TaskStore(join(first.home, "tasks"), new SecretRedactor()).get(queued.id)?.spec.prompt).toBe("Second task: subscribe [REDACTED]");

    const second = createHarness({ home: first.home, script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "subscribed" } }]] } });
    harnesses.push(second);
    second.redactor.add(EMAIL);
    await second.engine.start();
    const done = await second.engine.waitTask(queued.id, { timeoutMs: 30_000 });
    expect(done.status).toBe("succeeded");
    expect(done.spec.prompt).toBe("Second task: subscribe [REDACTED]");
    expect((await second.engine.listTasks()).find((t) => t.id === queued.id)?.spec.prompt).toBe("Second task: subscribe [REDACTED]");
    const sent = second.mockLog().filter((e) => e.type === "prompt").map((e) => String(e["text"]));
    expect(sent.some((p) => p.includes(`Second task: subscribe ${EMAIL}`))).toBe(true);
    // The private copy is gone once the task has ended.
    expect(existsSync(join(dir, "execution.json"))).toBe(false);
  });
});
