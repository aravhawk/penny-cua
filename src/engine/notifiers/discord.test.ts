import { describe, expect, it, vi } from "vitest";
import { configSchema } from "../../config/schema.js";
import { EMPTY_USAGE, type Answer, type Question, type Task } from "../../types.js";
import { silentLogger } from "../../util/logger.js";
import { DiscordNotifier } from "./discord.js";
import { createNotifiers } from "./index.js";

const WEBHOOK = "https://discord.com/api/webhooks/1/SECRET-WEBHOOK-TOKEN";
const task: Task = { id: "task_1", spec: { prompt: "Check the order status" }, status: "waiting_input", agent: "a", createdAt: "", usage: { ...EMPTY_USAGE } };
const question = (over: Partial<Question> = {}): Question => ({ id: "q1", taskId: "task_1", kind: "choice", prompt: "Which account?", options: ["Personal", "Work"], createdAt: "", expiresAt: new Date(Date.now() + 600_000).toISOString(), ...over });

interface Message {
  id: string;
  content: string;
  author: { id: string; bot?: boolean };
  message_reference?: { message_id: string };
}

function fakeDiscord() {
  const posts: Array<{ url: string; body: { content: string; allowed_mentions: unknown } }> = [];
  const gets: Array<{ url: string; auth: string }> = [];
  const responses: Array<Message[] | { status: 429; retry_after: number }> = [];
  let nextId = 1000;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ id: String(nextId++) }), { status: 200 });
    }
    gets.push({ url: String(url), auth: (init.headers as Record<string, string>)["authorization"] ?? "" });
    const next = responses.shift() ?? [];
    if (!Array.isArray(next)) return new Response(JSON.stringify({ retry_after: next.retry_after }), { status: 429 });
    return new Response(JSON.stringify(next), { status: 200 });
  }) as unknown as typeof fetch;
  return { posts, gets, responses, fetchImpl };
}

const sleepFast = (_ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, 2);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))), { once: true });
  });

async function setup(discord: Record<string, unknown> = {}, sleeps: number[] = [], existing: Message[] = []) {
  const dc = fakeDiscord();
  if (existing.length > 0) dc.responses.push(existing);
  const config = configSchema.parse({ notifiers: { discord: { webhookUrl: WEBHOOK, botToken: "bot-token", channelId: "55", allowedUserIds: ["u1"], ...discord } } });
  const [notifier] = createNotifiers(config, {
    fetch: dc.fetchImpl,
    logger: silentLogger,
    resolveSecret: async (ref) => (typeof ref === "string" ? ref : undefined),
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      await sleepFast(ms, signal);
    },
  });
  const answers: Array<{ taskId: string; questionId: string; answer: Answer }> = [];
  await notifier?.start(async (taskId, questionId, answer) => void answers.push({ taskId, questionId, answer }));
  return { dc, notifier: notifier as NonNullable<typeof notifier>, answers };
}

const until = async (cond: () => boolean): Promise<void> => vi.waitFor(() => expect(cond()).toBe(true), { timeout: 2000, interval: 5 });
const msg = (id: string, content: string, over: Partial<Message> = {}): Message => ({ id, content, author: { id: "u1" }, ...over });

describe("DiscordNotifier", () => {
  it("posts questions through the webhook without mentions, listing options", async () => {
    const { dc, notifier } = await setup();
    await notifier.notifyQuestion(task, question());
    expect(dc.posts[0]?.url).toBe(`${WEBHOOK}?wait=true`);
    expect(dc.posts[0]?.body.allowed_mentions).toEqual({ parse: [] });
    expect(dc.posts[0]?.body.content).toContain("Which account?");
    expect(dc.posts[0]?.body.content).toContain("1. Personal");
    expect(dc.posts[0]?.body.content).toContain("2. Work");
    await notifier.stop();
  });

  it("treats a reply to the question message as the answer, accepting option numbers", async () => {
    const { dc, notifier, answers } = await setup({}, [], [msg("900", "old chatter")]);
    await until(() => dc.gets.length >= 1);
    await notifier.notifyQuestion(task, question());
    dc.responses.push([msg("1001", "2", { message_reference: { message_id: "1000" } })]);
    await until(() => answers.length === 1);
    expect(answers[0]).toEqual({ taskId: "task_1", questionId: "q1", answer: { value: "Work", by: "discord:u1" } });
    expect(dc.gets[0]?.url).toContain("limit=1");
    expect(dc.gets[1]?.url).toContain("after=900");
    expect(dc.gets[0]?.auth).toBe("Bot bot-token");
    await notifier.stop();
  });

  it("does not answer from messages that existed before start", async () => {
    const { dc, notifier, answers } = await setup({}, [], [msg("5", "Work")]);
    await notifier.notifyQuestion(task, question());
    await until(() => dc.gets.length >= 3);
    expect(answers).toHaveLength(0);
    await notifier.stop();
  });

  it("ignores messages sent between the last poll and the question", async () => {
    const { dc, notifier, answers } = await setup({}, [], [msg("900", "earlier")]);
    try {
      await until(() => dc.gets.length >= 1);
      await notifier.notifyQuestion(task, question());
      dc.responses.push([msg("1001", "Work"), msg("999", "Personal")]);
      await until(() => answers.length === 1);
      expect(answers[0]?.answer.value).toBe("Work");
    } finally {
      await notifier.stop();
    }
  });

  it("retries a failed token lookup and accepts a reply posted during recovery", async () => {
    const dc = fakeDiscord();
    let attempts = 0;
    const notifier = new DiscordNotifier({ webhookUrl: WEBHOOK, botToken: { vault: "bot" }, channelId: "55", allowedUserIds: [] }, {
      fetch: dc.fetchImpl, logger: silentLogger, sleep: sleepFast,
      resolveSecret: async (ref) => {
        if (typeof ref === "string") return ref;
        if (++attempts === 1) throw new Error("vault unavailable");
        return "bot-token";
      },
    });
    const answer = vi.fn();
    await notifier.start(answer);
    try {
      await notifier.notifyQuestion(task, question());
      dc.responses.push([msg("1001", "Work", { message_reference: { message_id: "1000" } })]);
      await until(() => answer.mock.calls.length === 1);
      expect(answer).toHaveBeenCalledWith("task_1", "q1", { value: "Work", by: "discord:u1" });
    } finally {
      await notifier.stop();
    }
  });

  it("accepts a plain message when one question is open, but ignores bots and strangers", async () => {
    const { dc, notifier, answers } = await setup();
    await until(() => dc.gets.length >= 1);
    await notifier.notifyQuestion(task, question({ kind: "code", options: undefined, prompt: "Code?" }));
    dc.responses.push([msg("1001", "111111", { author: { id: "bot", bot: true } }), msg("1002", "222222", { author: { id: "stranger" } }), msg("1003", "333333")]);
    await until(() => answers.length === 1);
    expect(answers[0]?.answer).toEqual({ value: "333333", by: "discord:u1" });
    await notifier.stop();
  });

  it("ignores ambiguous plain messages when several questions are open", async () => {
    const { dc, notifier, answers } = await setup();
    await until(() => dc.gets.length >= 1);
    await notifier.notifyQuestion(task, question({ id: "qa", kind: "text", options: undefined }));
    await notifier.notifyQuestion(task, question({ id: "qb", kind: "text", options: undefined }));
    dc.responses.push([msg("1002", "hello")]);
    await until(() => dc.gets.length >= 3);
    expect(answers).toHaveLength(0);
    dc.responses.push([msg("1003", "to b", { message_reference: { message_id: "1001" } })]);
    await until(() => answers.length === 1);
    expect(answers[0]?.questionId).toBe("qb");
    await notifier.stop();
  });

  it("anyone in the channel may answer when allowedUserIds is empty", async () => {
    const { dc, notifier, answers } = await setup({ allowedUserIds: [] });
    await until(() => dc.gets.length >= 1);
    await notifier.notifyQuestion(task, question({ kind: "text", options: undefined }));
    dc.responses.push([msg("1001", "hi", { author: { id: "anyone" } })]);
    await until(() => answers.length === 1);
    expect(answers[0]?.answer.by).toBe("discord:anyone");
    await notifier.stop();
  });

  it("is notify-only without a bot token", async () => {
    const { dc, notifier } = await setup({ botToken: undefined, channelId: undefined });
    await notifier.notifyDone({ ...task, status: "succeeded", result: { outcome: "success", summary: "All good", artifactIds: [] } });
    await new Promise((r) => setTimeout(r, 30));
    expect(dc.gets).toHaveLength(0);
    expect(dc.posts[0]?.body.content).toContain("All good");
    await notifier.stop();
  });

  it("waits out 429 responses using retry_after", async () => {
    const sleeps: number[] = [];
    const { dc, notifier } = await setup({}, sleeps);
    dc.responses.push({ status: 429, retry_after: 2.5 });
    await until(() => sleeps.includes(2500));
    await notifier.stop();
  });

  it("does not throw when the webhook fails, and never logs the webhook URL", async () => {
    const warnings: string[] = [];
    const config = configSchema.parse({ notifiers: { discord: { webhookUrl: WEBHOOK } } });
    const [notifier] = createNotifiers(config, {
      fetch: (async () => new Response("no", { status: 500 })) as typeof fetch,
      logger: { ...silentLogger, warn: (m, meta) => void warnings.push(`${m} ${JSON.stringify(meta)}`) },
      resolveSecret: async (ref) => (typeof ref === "string" ? ref : undefined),
    });
    await expect(notifier?.notifyQuestion(task, question())).resolves.toBeUndefined();
    expect(warnings[0]).toContain("HTTP 500");
    expect(warnings.join("")).not.toContain("SECRET-WEBHOOK-TOKEN");
  });

  it("stop() ends polling", async () => {
    const { dc, notifier } = await setup();
    await until(() => dc.gets.length >= 1);
    await notifier.stop();
    const count = dc.gets.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(dc.gets.length).toBe(count);
  });
});
