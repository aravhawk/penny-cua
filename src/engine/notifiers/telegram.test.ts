import { describe, expect, it, vi } from "vitest";
import { configSchema } from "../../config/schema.js";
import { EMPTY_USAGE, type Answer, type Question, type Task } from "../../types.js";
import { silentLogger } from "../../util/logger.js";
import { createNotifiers } from "./index.js";

const TOKEN = "123456:SECRET-BOT-TOKEN";
const task: Task = { id: "task_1", spec: { prompt: "Check the order status" }, status: "waiting_input", agent: "a", createdAt: "", usage: { ...EMPTY_USAGE } };
const question = (over: Partial<Question> = {}): Question => ({ id: "q1", taskId: "task_1", kind: "choice", prompt: "Which account?", options: ["Personal", "Work"], createdAt: "", expiresAt: new Date(Date.now() + 600_000).toISOString(), ...over });

interface Sent {
  method: string;
  body: Record<string, unknown>;
}

function fakeTelegram() {
  const sent: Sent[] = [];
  let waiter: ((updates: unknown[]) => void) | undefined;
  const queued: unknown[][] = [];
  let messageId = 100;
  let failPolls = 0;
  const json = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }));
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const method = String(url).split("/").pop() ?? "";
    expect(String(url)).toContain(`/bot${TOKEN}/`);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push({ method, body });
    if (method === "getUpdates") {
      if (failPolls > 0) {
        failPolls--;
        throw new Error(`connect failed for ${url}`);
      }
      const next = queued.shift();
      if (next) return json(next);
      return new Promise<Response>((resolve, reject) => {
        waiter = (updates) => resolve(json(updates));
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }
    if (method === "sendMessage") return json({ message_id: messageId++ });
    return json(true);
  }) as unknown as typeof fetch;
  return {
    sent,
    fetchImpl,
    push(updates: unknown[]): void {
      if (waiter) {
        const w = waiter;
        waiter = undefined;
        w(updates);
      } else queued.push(updates);
    },
    failNextPolls(n: number): void {
      failPolls = n;
    },
    of: (method: string): Sent[] => sent.filter((s) => s.method === method),
  };
}

async function setup(telegram: Record<string, unknown> = {}, warn: string[] = [], failPolls = 0) {
  const tg = fakeTelegram();
  tg.failNextPolls(failPolls);
  const config = configSchema.parse({ notifiers: { telegram: { botToken: TOKEN, chatId: 42, allowedUserIds: [7], ...telegram } } });
  const logger = { ...silentLogger, warn: (m: string, meta?: Record<string, unknown>) => void warn.push(`${m} ${JSON.stringify(meta)}`) };
  const [notifier] = createNotifiers(config, {
    fetch: tg.fetchImpl,
    logger,
    resolveSecret: async (ref) => (typeof ref === "string" ? ref : undefined),
    sleep: async () => undefined,
  });
  const answers: Array<{ taskId: string; questionId: string; answer: Answer }> = [];
  let reject: Error | undefined;
  await notifier?.start(async (taskId, questionId, answer) => {
    if (reject) throw reject;
    answers.push({ taskId, questionId, answer });
  });
  return { tg, notifier: notifier as NonNullable<typeof notifier>, answers, failAnswers: (e: Error) => void (reject = e) };
}

const callback = (data: string, chatId = 42, userId = 7) => ({ update_id: Math.floor(Math.random() * 1e6), callback_query: { id: "cb1", data, from: { id: userId }, message: { message_id: 100, chat: { id: chatId } } } });
const text = (value: string, extra: Record<string, unknown> = {}, chatId = 42, userId = 7) => ({ update_id: Math.floor(Math.random() * 1e6), message: { message_id: 500, text: value, chat: { id: chatId }, from: { id: userId }, ...extra } });
const until = async (cond: () => boolean): Promise<void> => vi.waitFor(() => expect(cond()).toBe(true), { timeout: 2000, interval: 5 });

describe("TelegramNotifier", () => {
  it("is created only when configured", () => {
    expect(createNotifiers(configSchema.parse({}), { logger: silentLogger, resolveSecret: async () => undefined })).toEqual([]);
  });

  it("sends choice questions with one button per option and records the tapped answer", async () => {
    const { tg, notifier, answers } = await setup();
    await notifier.notifyQuestion(task, question());
    const msg = tg.of("sendMessage")[0]?.body as { chat_id: string; text: string; reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } };
    expect(msg.chat_id).toBe("42");
    expect(msg.text).toContain("Which account?");
    expect(msg.text).toContain("task_1");
    const buttons = msg.reply_markup.inline_keyboard.flat();
    expect(buttons.map((b) => b.text)).toEqual(["Personal", "Work"]);
    expect(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64)).toBe(true);

    tg.push([callback(buttons[1]?.callback_data ?? "")]);
    await until(() => answers.length === 1);
    expect(answers[0]).toEqual({ taskId: "task_1", questionId: "q1", answer: { value: "Work", by: "telegram:7" } });
    await until(() => tg.of("editMessageReplyMarkup").length === 1);
    expect(tg.of("answerCallbackQuery")[0]?.body["text"]).toBe("Recorded.");
    await notifier.stop();
  });

  it("keeps a long question within Telegram's message limit", async () => {
    const { tg, notifier } = await setup();
    await notifier.notifyQuestion(task, question({ kind: "text", options: undefined, prompt: `<${"x".repeat(6000)}>` }));
    const msg = tg.of("sendMessage")[0]?.body as { text: string };
    expect(msg.text.replace(/&[a-z#0-9]+;/g, "_").length).toBeLessThanOrEqual(4096);
    expect(msg.text.startsWith("penny-cua needs input")).toBe(true);
    expect(msg.text).toContain("&lt;xxx");
    await notifier.stop();
  });

  it("maps approval and payment buttons to protocol values and shows payment details", async () => {
    const { tg, notifier } = await setup();
    await notifier.notifyQuestion(task, question({ id: "q2", kind: "approval", options: undefined, prompt: "Tap yes on your phone" }));
    await notifier.notifyQuestion(task, question({ id: "q3", kind: "payment", options: undefined, prompt: "Approve purchase", payment: { amount: "19.99", currency: "USD", merchant: "shop.example.com", approvalUrl: "https://link.com/approve/lsrq_1" } }));
    const [approval, payment] = tg.of("sendMessage").map((s) => s.body as { text: string; reply_markup: { inline_keyboard: Array<Array<{ text: string }>> } });
    expect(approval?.reply_markup.inline_keyboard.flat().map((b) => b.text)).toEqual(["Done", "Can't do it"]);
    expect(payment?.reply_markup.inline_keyboard.flat().map((b) => b.text)).toEqual(["Approve", "Deny"]);
    expect(payment?.text).toContain("19.99 USD at shop.example.com");
    expect(payment?.text).toContain("Approve in Link: https://link.com/approve/lsrq_1");
    expect(payment?.text).toContain("approved in the Link app, not here");
    await notifier.stop();
  });

  it("accepts a reply to a code question and deletes the human's message", async () => {
    const { tg, notifier, answers } = await setup();
    await notifier.notifyQuestion(task, question({ kind: "code", options: undefined, prompt: "SMS code?" }));
    expect((tg.of("sendMessage")[0]?.body as { text: string }).text).toContain("Reply to this message");
    tg.push([text("493021", { reply_to_message: { message_id: 100 } })]);
    await until(() => answers.length === 1);
    expect(answers[0]?.answer).toEqual({ value: "493021", by: "telegram:7" });
    await until(() => tg.of("deleteMessage").length === 1);
    await notifier.stop();
  });

  it("accepts a non-reply only when exactly one question is open", async () => {
    const { tg, notifier, answers } = await setup();
    await notifier.notifyQuestion(task, question({ id: "qa", kind: "text", options: undefined, prompt: "Name?" }));
    await notifier.notifyQuestion(task, question({ id: "qb", kind: "text", options: undefined, prompt: "Order?" }));
    tg.push([text("ambiguous")]);
    await until(() => tg.of("getUpdates").length >= 2);
    expect(answers).toHaveLength(0);
    tg.push([text("Alice", { reply_to_message: { message_id: 100 } })]);
    await until(() => answers.length === 1);
    expect(answers[0]?.questionId).toBe("qa");
    tg.push([text("A-17")]);
    await until(() => answers.length === 2);
    expect(answers[1]?.questionId).toBe("qb");
    await notifier.stop();
  });

  it("parses numbers for choices and re-prompts on unusable text", async () => {
    const { tg, notifier, answers } = await setup();
    await notifier.notifyQuestion(task, question());
    tg.push([text("maybe", { reply_to_message: { message_id: 100 } })]);
    await until(() => tg.of("sendMessage").length === 2);
    expect((tg.of("sendMessage")[1]?.body as { text: string }).text).toContain("1. Personal");
    expect(answers).toHaveLength(0);
    tg.push([text("2", { reply_to_message: { message_id: 100 } })]);
    await until(() => answers.length === 1);
    expect(answers[0]?.answer.value).toBe("Work");
    await notifier.stop();
  });

  it("routes a reply to the bot's retry prompt while another question is open", async () => {
    const { tg, notifier, answers } = await setup();
    await notifier.notifyQuestion(task, question());
    await notifier.notifyQuestion({ ...task, id: "task_2" }, question({ id: "q2", taskId: "task_2" }));
    tg.push([text("maybe", { reply_to_message: { message_id: 100 } })]);
    await until(() => tg.of("getUpdates").length === 2);
    tg.push([text("2", { reply_to_message: { message_id: 102 } })]);
    await until(() => tg.of("getUpdates").length === 3);
    await notifier.stop();
    expect(answers).toEqual([{ taskId: "task_1", questionId: "q1", answer: { value: "Work", by: "telegram:7" } }]);
  });

  it("retires a finished task's question even if its notification is still in flight", async () => {
    const { tg, notifier, answers } = await setup();
    const sending = notifier.notifyQuestion(task, question());
    await notifier.notifyDone({ ...task, status: "cancelled" });
    await sending;
    await notifier.notifyQuestion({ ...task, id: "task_2" }, question({ id: "q2", taskId: "task_2" }));
    tg.push([text("2"), text("1", { reply_to_message: { message_id: 100 } })]);
    await until(() => tg.of("getUpdates").length === 2);
    await notifier.stop();
    expect(answers).toEqual([{ taskId: "task_2", questionId: "q2", answer: { value: "Work", by: "telegram:7" } }]);
  });

  it("ignores other chats and users that are not allowed", async () => {
    const { tg, notifier, answers } = await setup();
    await notifier.notifyQuestion(task, question({ kind: "text", options: undefined }));
    tg.push([text("from another chat", {}, 999, 7), text("from a stranger", {}, 42, 8), callback("whatever", 999, 7)]);
    tg.push([text("legit")]);
    await until(() => answers.length === 1);
    expect(answers[0]?.answer.value).toBe("legit");
    expect(tg.of("answerCallbackQuery")).toHaveLength(0);
    await notifier.stop();
  });

  it("serves everyone in the chat when allowedUserIds is empty", async () => {
    const { tg, notifier, answers } = await setup({ allowedUserIds: [] });
    await notifier.notifyQuestion(task, question({ kind: "text", options: undefined }));
    tg.push([text("hi", {}, 42, 12345)]);
    await until(() => answers.length === 1);
    expect(answers[0]?.answer.by).toBe("telegram:12345");
    await notifier.stop();
  });

  it("rejects taps on expired questions", async () => {
    const { tg, notifier, answers } = await setup();
    await notifier.notifyQuestion(task, question({ expiresAt: new Date(Date.now() + 40).toISOString() }));
    const key = (tg.of("sendMessage")[0]?.body as { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } }).reply_markup.inline_keyboard[0]?.[0]?.callback_data ?? "";
    await new Promise((r) => setTimeout(r, 80));
    tg.push([callback(key)]);
    await until(() => tg.of("answerCallbackQuery").length === 1);
    expect(tg.of("answerCallbackQuery")[0]?.body["text"]).toContain("expired");
    expect(answers).toHaveLength(0);
    await notifier.stop();
  });

  it("reports answer failures back to the human", async () => {
    const { tg, notifier, failAnswers } = await setup();
    failAnswers(new Error("question has expired"));
    await notifier.notifyQuestion(task, question({ kind: "text", options: undefined }));
    tg.push([text("x")]);
    await until(() => tg.of("sendMessage").length === 2);
    expect((tg.of("sendMessage")[1]?.body as { text: string }).text).toContain("question has expired");
    await notifier.stop();
  });

  it("sends a completion summary", async () => {
    const { tg, notifier } = await setup();
    await notifier.notifyDone({ ...task, status: "succeeded", result: { outcome: "success", summary: "Order 17 shipped <today>", artifactIds: [] }, usage: { ...EMPTY_USAGE, costUsd: 0.0123, costSource: "agent", steps: 9 } });
    const body = (tg.of("sendMessage")[0]?.body as { text: string }).text;
    expect(body).toContain("succeeded");
    expect(body).toContain("Order 17 shipped &lt;today&gt;");
    expect(body).toContain("$0.0123");
    await notifier.stop();
  });

  it("keeps the bot token out of logs and errors, and recovers from polling failures", async () => {
    const warnings: string[] = [];
    const { tg, notifier, answers } = await setup({}, warnings, 2);
    await notifier.notifyQuestion(task, question({ kind: "text", options: undefined }));
    await until(() => tg.of("getUpdates").length >= 3);
    tg.push([text("recovered")]);
    await until(() => answers.length === 1);
    expect(warnings.some((w) => w.includes("polling failed"))).toBe(true);
    expect(warnings.join("\n")).not.toContain("SECRET-BOT-TOKEN");
    await notifier.stop();
  });

  it("stop() aborts long polling", async () => {
    const { tg, notifier } = await setup();
    await until(() => tg.of("getUpdates").length >= 1);
    await expect(notifier.stop()).resolves.toBeUndefined();
  });
});
