import { describe, expect, it } from "vitest";
import type { Answer, NewQuestion, RunnerContext, ToolDefinition } from "../../types.js";
import { QuestionTimeoutError } from "../hitl.js";
import { createBuiltinTools, pointsAtBrowser } from "./builtin.js";

function askHuman(opts: { headless?: boolean; questionTimeoutSec?: number; answer?: (q: NewQuestion) => Promise<Answer> } = {}) {
  const asked: NewQuestion[] = [];
  const ctx = {
    config: { limits: { questionTimeoutSec: opts.questionTimeoutSec ?? 14_400 } },
    ...(opts.headless === undefined ? {} : { headless: opts.headless }),
    ask: async (q: NewQuestion) => {
      asked.push(q);
      return opts.answer ? opts.answer(q) : { value: "done" };
    },
    log: () => undefined,
  } as unknown as RunnerContext;
  const tool = createBuiltinTools(ctx, { prompt: "p" }, { onFinish: () => undefined, onProgress: () => undefined, artifactIds: () => [] }).find((t) => t.name === "ask_human") as ToolDefinition;
  const call = async (args: Record<string, unknown>) => {
    const res = await tool.handler(args);
    return { isError: res.isError === true, text: res.content.map((p) => (p.type === "text" ? p.text : "")).join("") };
  };
  return { tool, asked, call };
}

const WINDOW_PROMPT = "Please complete the step yourself in this browser window, then answer done.";

describe("ask_human wording when the browser is headless", () => {
  it("tells the agent the human cannot see a headless browser, and refuses a question that sends them to its window", async () => {
    const { tool, asked, call } = askHuman({ headless: true });
    expect(tool.description).toMatch(/headless: the human cannot see or use it/);
    expect(tool.description).not.toMatch(/can see the live browser window/);
    const res = await call({ kind: "approval", prompt: WINDOW_PROMPT });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Not asked: the browser runs headless/);
    expect(asked).toHaveLength(0);
  });

  it("still asks headless questions that do not point at the browser", async () => {
    const { asked, call } = askHuman({ headless: true });
    expect((await call({ kind: "approval", prompt: "Tap Yes on the sign-in prompt on your phone" })).isError).toBe(false);
    expect((await call({ kind: "code", prompt: "Enter the 6-digit code sent to your email", include_screenshot: true })).isError).toBe(false);
    expect(asked.map((q) => q.prompt)).toEqual(["Tap Yes on the sign-in prompt on your phone", "Enter the 6-digit code sent to your email"]);
  });

  it("lets a headed browser's question mention the live window", async () => {
    const { tool, asked, call } = askHuman({ headless: false });
    expect(tool.description).toMatch(/can see the live browser window/);
    expect(tool.description).not.toMatch(/headless/);
    expect((await call({ kind: "approval", prompt: WINDOW_PROMPT })).isError).toBe(false);
    expect(asked[0]?.prompt).toBe(WINDOW_PROMPT);
  });

  it("refuses a headless choice whose options send the human to the browser tab", async () => {
    const { asked, call } = askHuman({ headless: true });
    const res = await call({ kind: "choice", prompt: "How should I continue?", options: ["Click Allow in the current tab", "Skip this step"] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Not asked: the browser runs headless/);
    expect(asked).toHaveLength(0);
    expect((await call({ kind: "choice", prompt: "Which plan?", options: ["Basic", "Pro"] })).isError).toBe(false);
  });

  it("refuses headless questions that send the human to the current, active or other tab", async () => {
    const { asked, call } = askHuman({ headless: true });
    for (const prompt of ["Please complete the CAPTCHA in the current tab and select Done.", "Click Allow in this tab, then answer done", "Switch to the other tab and approve the login", "Approve it in the active window"]) {
      const res = await call({ kind: "approval", prompt });
      expect(res.isError, prompt).toBe(true);
      expect(res.text, prompt).toMatch(/Not asked: the browser runs headless/);
    }
    expect(asked).toHaveLength(0);
    for (const prompt of ["Which tab of the spreadsheet should I use?", "Open the link in your browser and paste the code"]) expect(pointsAtBrowser(prompt), prompt).toBe(false);
  });

  it("recognizes prompts that send the human to the browser window", () => {
    for (const p of [WINDOW_PROMPT, "Solve the captcha in the browser window", "Click Allow in the browser tab", "Log in on this window", "Finish checkout in the browser"]) expect(pointsAtBrowser(p), p).toBe(true);
    for (const p of ["Tap Yes on your phone", "What is the order number?", "Open the link in your browser and paste the code", "Approve the payment in the Link app"]) expect(pointsAtBrowser(p), p).toBe(false);
  });
});

describe("ask_human wait", () => {
  it("never waits less than limits.questionTimeoutSec, but an agent may ask for longer", async () => {
    const { asked, call } = askHuman({ questionTimeoutSec: 14_400 });
    await call({ kind: "text", prompt: "Which plan?", timeout_sec: 60 });
    await call({ kind: "text", prompt: "Which plan?", timeout_sec: 86_400 });
    expect(asked[0]?.timeoutSec).toBeUndefined();
    expect(asked[1]?.timeoutSec).toBe(86_400);
  });

  it("says on expiry that the browser stays open for a continuation", async () => {
    const { call } = askHuman({
      answer: async () => {
        throw new QuestionTimeoutError(14_400);
      },
    });
    const res = await call({ kind: "code", prompt: "SMS code?" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/No answer within 14400s/);
    expect(res.text).toMatch(/browser stays open on this page.*resumeFrom/);
  });
});
