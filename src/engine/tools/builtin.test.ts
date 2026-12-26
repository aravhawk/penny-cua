import { describe, expect, it } from "vitest";
import type { Answer, ArtifactRef, NewQuestion, RunnerContext, TaskResult, TaskSpec, ToolDefinition } from "../../types.js";
import { QuestionCancelledError, QuestionTimeoutError } from "../hitl.js";
import { createBuiltinTools } from "./builtin.js";

function setup(spec: TaskSpec = { prompt: "p" }, ask: (q: NewQuestion) => Promise<Answer> = async () => ({ value: "ok" })) {
  const saved: Array<{ name: string; kind: string; mime: string; data: Buffer | string }> = [];
  const logs: string[] = [];
  const finished: TaskResult[] = [];
  const progress: string[] = [];
  const ctx = {
    config: { limits: { questionTimeoutSec: 30 } },
    ask,
    log: (_l: string, t: string) => void logs.push(t),
    browser: { screenshot: async () => Buffer.from("png") },
    saveArtifact: async (input: { name: string; kind: ArtifactRef["kind"]; mime: string; data: Buffer | string }) => {
      saved.push(input);
      return { id: `art_${saved.length}`, name: input.name, bytes: 3, taskId: "t", kind: input.kind, mime: input.mime, createdAt: "", path: "" } satisfies ArtifactRef;
    },
  } as unknown as RunnerContext;
  const tools = createBuiltinTools(ctx, spec, { onFinish: (r) => void finished.push(r), onProgress: (t) => void progress.push(t), artifactIds: () => ["art_1"] });
  const get = (name: string): ToolDefinition => tools.find((t) => t.name === name) as ToolDefinition;
  const text = (r: { content: Array<{ text?: string }> }): string => r.content[0]?.text ?? "";
  return { get, saved, logs, finished, progress, text };
}

describe("builtin tools", () => {
  it("exposes the five documented tools", () => {
    const { get } = setup();
    expect(["ask_human", "finish_task", "save_artifact", "take_screenshot_artifact", "report_progress"].map((n) => get(n).name)).toHaveLength(5);
  });

  describe("ask_human", () => {
    it("returns the answer text and maps approvals to plain sentences", async () => {
      const asked: NewQuestion[] = [];
      const { get, text } = setup({ prompt: "p" }, async (q) => {
        asked.push(q);
        return { value: q.kind === "approval" ? "done" : "483920" };
      });
      expect(text(await get("ask_human").handler({ kind: "code", prompt: "SMS code?", include_screenshot: true, timeout_sec: 60 }))).toBe("Answer: 483920");
      expect(asked[0]).toMatchObject({ kind: "code", includeScreenshot: true, timeoutSec: 60 });
      expect(text(await get("ask_human").handler({ kind: "approval", prompt: "Tap yes" }))).toContain("completed");
    });

    it("requires two options for choices", async () => {
      const { get, text } = setup();
      const res = await get("ask_human").handler({ kind: "choice", prompt: "pick one", options: ["a"] });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain("two options");
    });

    it("turns timeouts and cancellations into error results", async () => {
      const timeout = setup({ prompt: "p" }, async () => {
        throw new QuestionTimeoutError(90);
      });
      const res = await timeout.get("ask_human").handler({ kind: "text", prompt: "what?" });
      expect(res).toMatchObject({ isError: true });
      expect(timeout.text(res)).toContain("No answer within 90s");
      const cancelled = setup({ prompt: "p" }, async () => {
        throw new QuestionCancelledError("task cancelled");
      });
      expect((await cancelled.get("ask_human").handler({ kind: "text", prompt: "what?" })).isError).toBe(true);
    });
  });

  describe("finish_task", () => {
    it("accepts a result once and only keeps known artifact ids", async () => {
      const { get, finished, text } = setup();
      const res = await get("finish_task").handler({ outcome: "success", summary: "done", data: { a: 1 }, artifact_ids: ["art_1", "art_9"] });
      expect(text(res)).toContain("1 unknown artifact");
      expect(finished).toEqual([{ outcome: "success", summary: "done", data: { a: 1 }, artifactIds: ["art_1"] }]);
      expect(text(await get("finish_task").handler({ outcome: "success", summary: "again" }))).toContain("already finished");
      expect(finished).toHaveLength(1);
    });

    it("marks failures with an error", async () => {
      const { get, finished } = setup();
      await get("finish_task").handler({ outcome: "failure", summary: "blocked by captcha" });
      expect(finished[0]).toMatchObject({ outcome: "failure", error: "blocked by captcha" });
    });

    it("gives feedback on schema mismatches twice, then accepts with a warning", async () => {
      const { get, finished, logs, text } = setup({ prompt: "p", outputSchema: { type: "object", required: ["price"], properties: { price: { type: "number" } } } });
      const finish = get("finish_task");
      for (let i = 0; i < 2; i++) {
        const res = await finish.handler({ outcome: "success", summary: "s", data: { price: "x" } });
        expect(res.isError).toBe(true);
        expect(text(res)).toContain("$.price: expected number");
      }
      expect((await finish.handler({ outcome: "success", summary: "s", data: { price: "x" } })).isError).toBeUndefined();
      expect(finished).toHaveLength(1);
      expect(logs.some((l) => l.includes("does not match outputSchema"))).toBe(true);
    });

    it("parses JSON passed as a string and skips validation for failures", async () => {
      const { get, finished } = setup({ prompt: "p", outputSchema: { type: "object", required: ["a"] } });
      await get("finish_task").handler({ outcome: "success", summary: "s", data: '{"a": 1}' });
      expect(finished[0]?.data).toEqual({ a: 1 });
      const other = setup({ prompt: "p", outputSchema: { type: "object", required: ["a"] } });
      await other.get("finish_task").handler({ outcome: "failure", summary: "no data" });
      expect(other.finished).toHaveLength(1);
    });
  });

  describe("finish_task data given as a JSON string", () => {
    it("is stored as the object it encodes, with or without an output schema", async () => {
      const bare = setup();
      await bare.get("finish_task").handler({ outcome: "success", summary: "s", data: '{"story": "x", "comments": [1, 2]}' });
      expect(bare.finished[0]?.data).toEqual({ story: "x", comments: [1, 2] });
      const list = setup();
      await list.get("finish_task").handler({ outcome: "success", summary: "s", data: " [1, 2] " });
      expect(list.finished[0]?.data).toEqual([1, 2]);
    });

    it("keeps plain text, numbers-as-text and unparseable text as they are", async () => {
      for (const data of ["hello", "42", "{not json", '"quoted"']) {
        const t = setup();
        await t.get("finish_task").handler({ outcome: "success", summary: "s", data });
        expect(t.finished[0]?.data).toBe(data);
      }
    });

    it("keeps JSON-looking text when the schema asks for a string", async () => {
      const t = setup({ prompt: "p", outputSchema: { type: "string" } });
      await t.get("finish_task").handler({ outcome: "success", summary: "s", data: '{"a": 1}' });
      expect(t.finished[0]?.data).toBe('{"a": 1}');
    });
  });

  it("saves text and JSON artifacts with sensible mime types", async () => {
    const { get, saved, text } = setup();
    expect(text(await get("save_artifact").handler({ name: "table.csv", content: "a,b" }))).toContain("art_1");
    await get("save_artifact").handler({ name: "result", data: { x: 1 } });
    expect(saved[0]).toMatchObject({ name: "table.csv", kind: "file", mime: "text/csv" });
    expect(saved[1]).toMatchObject({ kind: "data", mime: "application/json" });
    expect(String(saved[1]?.data)).toContain('"x": 1');
    expect((await get("save_artifact").handler({ name: "empty" })).isError).toBe(true);
  });

  it("saves screenshots and records progress", async () => {
    const { get, saved, progress } = setup();
    await get("take_screenshot_artifact").handler({ name: "cart" });
    expect(saved[0]).toMatchObject({ name: "cart.png", kind: "screenshot", mime: "image/png" });
    await get("report_progress").handler({ message: "logged in" });
    expect(progress).toEqual(["logged in"]);
  });
});

describe("finish_task structured output", () => {
  it("preserves JSON-looking text for a nullable string schema", async () => {
    const { get, finished } = setup({ prompt: "p", outputSchema: { type: ["string", "null"] } });
    const data = '  {"a":1}  ';
    await get("finish_task").handler({ outcome: "success", summary: "done", data });
    expect(finished[0]?.data).toBe(data);
  });

  it.each(["enum", "const"])("accepts reordered object keys in %s without ignoring array order", async (keyword) => {
    const expected = { rows: [{ a: 1, b: 2 }, 3] };
    const { get, finished } = setup({ prompt: "p", outputSchema: { [keyword]: keyword === "enum" ? [expected] : expected } });
    const finish = (rows: unknown[]) => get("finish_task").handler({ outcome: "success", summary: "done", data: { rows } });
    expect((await finish([3, { b: 2, a: 1 }])).isError).toBe(true);
    await finish([{ b: 2, a: 1 }, 3]);
    expect(finished[0]?.data).toEqual(expected);
  });

  it("requires actual input fields even if their names are inherited", async () => {
    const { get, finished } = setup({ prompt: "p", outputSchema: { required: ["constructor"], properties: { toString: { type: "string" } } } });
    const result = await get("finish_task").handler({ outcome: "success", summary: "done", data: {} });
    expect(result.content[0]?.text).toContain("$.constructor: required");
    await get("finish_task").handler({ outcome: "success", summary: "done", data: { constructor: "factory" } });
    expect(finished).toHaveLength(1);
  });
});
