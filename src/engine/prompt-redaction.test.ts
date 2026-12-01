import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../tests/helpers/engine-harness.js";
import { EMPTY_USAGE } from "../types.js";
import { maskedValues, SecretRedactor } from "../util/redact.js";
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

    // A fresh daemon: its redactor does not know the email yet (vault values register later, asynchronously).
    const second = createHarness({ home: first.home, script: { turns: [[{ sleep: 500 }, { call: "penny.finish_task", args: { outcome: "success", summary: "subscribed" } }]] } });
    harnesses.push(second);
    await second.engine.start();
    expect((await second.engine.getTask(queued.id))?.spec.prompt).toBe("Second task: subscribe [REDACTED]");
    expect(JSON.stringify(await second.engine.listTasks())).not.toContain(EMAIL);
    const done = await second.engine.waitTask(queued.id, { timeoutMs: 30_000 });
    expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(EMAIL);
    expect(done.status).toBe("succeeded");
    expect(done.spec.prompt).toBe("Second task: subscribe [REDACTED]");
    expect((await second.engine.listTasks()).find((t) => t.id === queued.id)?.spec.prompt).toBe("Second task: subscribe [REDACTED]");
    const sent = second.mockLog().filter((e) => e.type === "prompt").map((e) => String(e["text"]));
    expect(sent.some((p) => p.includes(`Second task: subscribe ${EMAIL}`))).toBe(true);
    // The private copy is gone once the task has ended.
    expect(existsSync(join(dir, "execution.json"))).toBe(false);
  });

  it("after a cold restart, keeps a masked prompt value redacted in every public field even when the agent echoes it", async () => {
    const h = createHarness({
      script: { turns: [[{ say: `Subscribed ${EMAIL}.` }, { call: "penny.report_progress", args: { message: `signed up ${EMAIL}` } }, { call: "penny.finish_task", args: { outcome: "success", summary: `Subscribed ${EMAIL} to the newsletter`, data: { email: EMAIL } } }]] },
    });
    harnesses.push(h);
    // Saved by an earlier daemon that knew the email as a vault value; this daemon's redactor starts empty.
    const redactor = new SecretRedactor();
    redactor.add(EMAIL);
    new TaskStore(join(h.home, "tasks"), redactor).save({ id: "task_echo", spec: { prompt: `Subscribe ${EMAIL} to the newsletter` }, status: "queued", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } });
    await h.engine.start();
    const done = await h.engine.waitTask("task_echo", { timeoutMs: 30_000 });
    expect(done.status).toBe("succeeded");
    // The agent got the address, and every public view of the finished task masks it.
    expect(h.mockLog().some((e) => e.type === "prompt" && String(e["text"]).includes(`Subscribe ${EMAIL} to the newsletter`))).toBe(true);
    expect(done.result?.summary).toBe("Subscribed [REDACTED] to the newsletter");
    expect(JSON.stringify(done)).not.toContain(EMAIL);
    expect(JSON.stringify(await h.engine.getTask("task_echo"))).not.toContain(EMAIL);
    expect(JSON.stringify(await h.engine.listTasks())).not.toContain(EMAIL);
    const dir = join(h.home, "tasks", "task_echo");
    expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(EMAIL);
    expect(readFileSync(join(dir, "events.jsonl"), "utf8")).not.toContain(EMAIL);
    expect(existsSync(join(dir, "execution.json"))).toBe(false);
  });

  describe("after a cold restart, values that cannot be read back off the redacted prompt", () => {
    // Synthetic values only, assembled at runtime.
    const member = ["zz", "member", "77"].join("-");
    const named = ["Jane", "Doe", "placeholder22"].join(" ");

    const coldRun = async (prompt: string, registered: string[], echo: string): Promise<{ h: Harness; dir: string }> => {
      const h = createHarness({
        script: { turns: [[{ say: `Done: ${echo}` }, { call: "penny.finish_task", args: { outcome: "success", summary: `Used ${echo}`, data: { value: echo } } }]] },
      });
      harnesses.push(h);
      const redactor = new SecretRedactor();
      for (const value of registered) redactor.add(value);
      new TaskStore(join(h.home, "tasks"), redactor).save({ id: "task_cold", spec: { prompt }, status: "queued", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } });
      await h.engine.start();
      expect((await h.engine.waitTask("task_cold", { timeoutMs: 30_000 })).status).toBe("succeeded");
      expect(h.mockLog().some((e) => e.type === "prompt" && String(e["text"]).includes(prompt))).toBe(true);
      return { h, dir: join(h.home, "tasks", "task_cold") };
    };

    const expectNowhere = async (h: Harness, dir: string, value: string): Promise<void> => {
      const task = await h.engine.getTask("task_cold");
      expect(task?.result?.summary).toBe("Used [REDACTED]");
      expect(JSON.stringify(task)).not.toContain(value);
      expect(JSON.stringify(await h.engine.listTasks())).not.toContain(value);
      expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(value);
      expect(readFileSync(join(dir, "events.jsonl"), "utf8")).not.toContain(value);
    };

    for (const [label, echo] of [
      ["an adjacent value alone", () => EMAIL],
      ["a value containing the text between markers", () => named],
    ] as const) {
      it(`keeps ${label} redacted after a cold start that repairs an interrupted prompt update`, async () => {
        const value = echo();
        const h = createHarness({
          script: { turns: [[{ sleep: 800 }, { say: `Done: ${value}` }, { call: "penny.finish_task", args: { outcome: "success", summary: `Used ${value}`, data: { value } } }]] },
        });
        harnesses.push(h);
        const redactor = new SecretRedactor();
        for (const v of [member, EMAIL, named]) redactor.add(v);
        const prompt = `Use ${member}${EMAIL} and ${named} ${member} now`;
        new TaskStore(join(h.home, "tasks"), redactor).save({ id: "task_cold", spec: { prompt }, status: "queued", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } });
        const dir = join(h.home, "tasks", "task_cold");
        // A steering message was being added: execution.json got the new prompt, the daemon stopped before task.json.
        const sidecar = JSON.parse(readFileSync(join(dir, "execution.json"), "utf8")) as { prompt: string; public: string; secrets: string[] };
        expect(sidecar.secrets).toEqual(expect.arrayContaining([member, EMAIL, named]));
        const suffix = "\n\nAdditional instruction: weekly";
        writeFileSync(join(dir, "execution.json"), JSON.stringify({ ...sidecar, prompt: sidecar.prompt + suffix, public: sidecar.public + suffix }), { mode: 0o600 });

        await h.engine.start();
        // The repair kept the recorded values instead of wiping them with a redactor that did not know them yet.
        const repaired = JSON.parse(readFileSync(join(dir, "execution.json"), "utf8")) as { secrets: string[] };
        expect(repaired.secrets).toEqual(expect.arrayContaining([member, EMAIL, named]));
        expect(readFileSync(join(dir, "task.json"), "utf8")).toContain("Additional instruction: weekly");

        expect((await h.engine.waitTask("task_cold", { timeoutMs: 30_000 })).status).toBe("succeeded");
        expect(h.mockLog().some((e) => e.type === "prompt" && String(e["text"]).includes(prompt + suffix))).toBe(true);
        await expectNowhere(h, dir, value);
        expect(JSON.stringify(await h.engine.getTask("task_cold"))).not.toMatch(/placeholder22|member-77/);
      });
    }

    it("keeps the raw value redacted when the prompt held only its percent-encoded form", async () => {
      const { h, dir } = await coldRun(`Open https://x.example.test/?to=${encodeURIComponent(EMAIL)} and subscribe`, [EMAIL], EMAIL);
      await expectNowhere(h, dir, EMAIL);
    });

    it("keeps one of two adjacent masked values redacted when the agent echoes it alone", async () => {
      const { h, dir } = await coldRun(`Sign up ${member}${EMAIL} now`, [member, EMAIL], EMAIL);
      await expectNowhere(h, dir, EMAIL);
    });

    it("keeps a masked value that contains the text between two markers redacted when the agent echoes it", async () => {
      const { h, dir } = await coldRun(`Credentials: ${named} ${member} ok`, [named, member], named);
      await expectNowhere(h, dir, named);
    });
  });

  it("records a matched value as registered, not the encoded form that matched", () => {
    const redactor = new SecretRedactor();
    redactor.add(EMAIL);
    expect(redactor.matches(`to=${encodeURIComponent(EMAIL)}`)).toEqual([EMAIL]);
  });

  it("finds the values a redacted prompt masked", () => {
    const other = ["second", "example.test"].join("@");
    expect(maskedValues(`Use ${EMAIL} and ${other} now`, "Use [REDACTED] and [REDACTED] now")).toEqual([EMAIL, other]);
    expect(maskedValues(`${EMAIL}`, "[REDACTED]")).toEqual([EMAIL]);
    expect(maskedValues(`x ${EMAIL}${other} y`, "x [REDACTED][REDACTED] y")).toEqual([`${EMAIL}${other}`]);
    expect(maskedValues("no secrets here", "no secrets here")).toEqual([]);
    expect(maskedValues("something else", "Use [REDACTED] now")).toEqual([]);
  });

  describe("after a save that a crash cut short", () => {
    const seedQueued = (home: string, id: string, prompt: string): TaskStore => {
      const redactor = new SecretRedactor();
      redactor.add(EMAIL);
      const store = new TaskStore(join(home, "tasks"), redactor);
      store.save({ id, spec: { prompt }, status: "queued", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } });
      return store;
    };

    it("uses execution.json when it was written but task.json was not (a steering message was being added)", async () => {
      const h = createHarness({ script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] } });
      harnesses.push(h);
      const dir = join(h.home, "tasks", "task_cut1");
      seedQueued(h.home, "task_cut1", `Subscribe ${EMAIL}`);
      // Step one of the next save (prompt plus a steering message) reached disk; task.json still has the old prompt.
      writeFileSync(join(dir, "execution.json"), JSON.stringify({ prompt: `Subscribe ${EMAIL}\n\nAdditional instruction: weekly`, public: "Subscribe [REDACTED]\n\nAdditional instruction: weekly" }), { mode: 0o600 });
      await h.engine.start();
      const done = await h.engine.waitTask("task_cut1", { timeoutMs: 30_000 });
      expect(done.status).toBe("succeeded");
      expect(done.spec.prompt).toBe("Subscribe [REDACTED]\n\nAdditional instruction: weekly");
      expect(readFileSync(join(dir, "task.json"), "utf8")).not.toContain(EMAIL);
      const sent = h.mockLog().filter((e) => e.type === "prompt").map((e) => String(e["text"]));
      expect(sent.some((p) => p.includes(`Subscribe ${EMAIL}\n\nAdditional instruction: weekly`))).toBe(true);
      expect(existsSync(join(dir, "execution.json"))).toBe(false);
    });

    it("uses execution.json when task.json was written in the same save (nothing was cut)", async () => {
      const h = createHarness({ script: { turns: [[{ call: "penny.finish_task", args: { outcome: "success", summary: "ok" } }]] } });
      harnesses.push(h);
      seedQueued(h.home, "task_cut2", `Subscribe ${EMAIL}`);
      await h.engine.start();
      expect((await h.engine.waitTask("task_cut2", { timeoutMs: 30_000 })).status).toBe("succeeded");
      expect(h.mockLog().some((e) => e.type === "prompt" && String(e["text"]).includes(`Subscribe ${EMAIL}`))).toBe(true);
    });

    it("removes a plaintext execution.json left behind by a task that had already ended", async () => {
      const h = createHarness({ script: { turns: [] } });
      harnesses.push(h);
      const dir = join(h.home, "tasks", "task_cut3");
      seedQueued(h.home, "task_cut3", `Subscribe ${EMAIL}`);
      const sidecar = readFileSync(join(dir, "execution.json"), "utf8");
      // task.json reached its terminal state; the removal of execution.json did not happen.
      const redactor = new SecretRedactor();
      redactor.add(EMAIL);
      new TaskStore(join(h.home, "tasks"), redactor).save({ id: "task_cut3", spec: { prompt: `Subscribe ${EMAIL}` }, status: "succeeded", agent: "mock", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE } });
      writeFileSync(join(dir, "execution.json"), sidecar, { mode: 0o600 });
      await h.engine.start();
      expect(existsSync(join(dir, "execution.json"))).toBe(false);
      expect((await h.engine.getTask("task_cut3"))?.spec.prompt).toBe("Subscribe [REDACTED]");
    });
  });
});
