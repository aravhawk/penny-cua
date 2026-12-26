import { randomBytes } from "node:crypto";
import type { Config } from "../../config/schema.js";
import type { Answer, Notifier, Question, Task } from "../../types.js";
import { errorMessage } from "../../util/errors.js";
import { sleep as defaultSleep } from "../../util/time.js";
import { buttonsFor, doneLines, instructionFor, parseTextAnswer, questionLines } from "./format.js";
import type { NotifierDeps } from "./index.js";
import { escapeHtml, truncate } from "../../util/text.js";

/** Telegram allows 4096 characters per message, counted after HTML entities are parsed. */
const MESSAGE_LIMIT = 4000;

type TelegramConfig = NonNullable<Config["notifiers"]["telegram"]>;
type OnAnswer = (taskId: string, questionId: string, answer: Answer) => Promise<void>;

interface Pending {
  taskId: string;
  questionId: string;
  question: Pick<Question, "kind" | "options">;
  messageIds: number[];
  expiresAt: number;
}

interface CallbackTarget {
  taskId: string;
  questionId: string;
  value: string;
  expiresAt: number;
}

interface TelegramUpdate {
  update_id: number;
  message?: { message_id: number; text?: string; chat: { id: number | string }; from?: { id: number | string }; reply_to_message?: { message_id: number } };
  callback_query?: { id: string; data?: string; from: { id: number | string }; message?: { message_id: number; chat: { id: number | string } } };
}


/**
 * Telegram Bot API notifier. Sends questions with inline buttons (choice, approval, payment) or asks
 * for a reply (code, text), and long-polls getUpdates for the answers. Only the configured chat is
 * served, and when `allowedUserIds` is set only those users; everyone else is ignored silently.
 * The bot token appears only in request URLs, which are never logged or put into errors.
 */
export class TelegramNotifier implements Notifier {
  readonly name = "telegram";
  private token: string | undefined;
  private abort: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly byMessage = new Map<number, Pending>();
  private readonly callbacks = new Map<string, CallbackTarget>();

  constructor(
    private readonly cfg: TelegramConfig,
    private readonly deps: NotifierDeps,
  ) {}

  async notifyQuestion(task: Task, question: Question): Promise<void> {
    try {
      this.prune();
      // Completion can race sendMessage. Register first so a late response cannot reopen the question.
      const pending: Pending = { taskId: task.id, questionId: question.id, question, messageIds: [], expiresAt: Date.parse(question.expiresAt) };
      this.pending.set(question.id, pending);
      const buttons = buttonsFor(question);
      const text = escapeHtml(truncate([...questionLines(task, question), "", instructionFor(question.kind, question.options)].join("\n"), MESSAGE_LIMIT));
      const keyboard = buttons?.map((b) => {
        const key = randomBytes(6).toString("base64url");
        this.callbacks.set(key, { taskId: task.id, questionId: question.id, value: b.value, expiresAt: Date.parse(question.expiresAt) });
        return [{ text: b.label, callback_data: key }];
      });
      const sent = await this.api<{ message_id: number }>("sendMessage", {
        chat_id: this.cfg.chatId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      });
      this.trackMessage(pending, sent.message_id);
    } catch (err) {
      this.finish(question.id);
      this.deps.logger.warn("telegram notifyQuestion failed", { error: errorMessage(err) });
    }
  }

  async notifyDone(task: Task): Promise<void> {
    for (const [id, pending] of this.pending) if (pending.taskId === task.id) this.finish(id);
    try {
      await this.api("sendMessage", { chat_id: this.cfg.chatId, text: escapeHtml(truncate(doneLines(task).join("\n"), MESSAGE_LIMIT)), parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    } catch (err) {
      this.deps.logger.warn("telegram notifyDone failed", { error: errorMessage(err) });
    }
  }

  async start(onAnswer: OnAnswer): Promise<void> {
    if (this.loop) return;
    this.abort = new AbortController();
    this.loop = this.poll(onAnswer, this.abort.signal);
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    await this.loop?.catch(() => undefined);
    this.loop = undefined;
    this.abort = undefined;
  }

  private async poll(onAnswer: OnAnswer, signal: AbortSignal): Promise<void> {
    const sleep = this.deps.sleep ?? defaultSleep;
    let offset = 0;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const updates = await this.api<TelegramUpdate[]>("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] }, signal);
        backoff = 1000;
        for (const update of updates) {
          offset = update.update_id + 1;
          await this.handle(update, onAnswer).catch((err: unknown) => this.deps.logger.warn("telegram update failed", { error: errorMessage(err) }));
        }
      } catch (err) {
        if (signal.aborted) return;
        this.deps.logger.warn("telegram polling failed", { error: errorMessage(err) });
        await sleep(backoff, signal).catch(() => undefined);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  private authorized(chatId: number | string | undefined, userId: number | string | undefined): boolean {
    if (chatId === undefined || String(chatId) !== this.cfg.chatId) return false;
    return this.cfg.allowedUserIds.length === 0 || (userId !== undefined && this.cfg.allowedUserIds.includes(String(userId)));
  }

  private async handle(update: TelegramUpdate, onAnswer: OnAnswer): Promise<void> {
    this.prune();
    const cb = update.callback_query;
    if (cb) {
      if (!this.authorized(cb.message?.chat.id, cb.from.id)) return;
      const target = cb.data ? this.callbacks.get(cb.data) : undefined;
      if (!target || target.expiresAt < Date.now()) {
        await this.api("answerCallbackQuery", { callback_query_id: cb.id, text: "This question has expired." }).catch(() => undefined);
        return;
      }
      try {
        await onAnswer(target.taskId, target.questionId, { value: target.value, by: `telegram:${cb.from.id}` });
        this.finish(target.questionId);
        await this.api("answerCallbackQuery", { callback_query_id: cb.id, text: "Recorded." }).catch(() => undefined);
        if (cb.message) await this.api("editMessageReplyMarkup", { chat_id: this.cfg.chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
      } catch (err) {
        await this.api("answerCallbackQuery", { callback_query_id: cb.id, text: errorMessage(err).slice(0, 150) }).catch(() => undefined);
      }
      return;
    }

    const msg = update.message;
    if (!msg?.text || !this.authorized(msg.chat.id, msg.from?.id)) return;
    const replyTo = msg.reply_to_message?.message_id;
    let pending = replyTo !== undefined ? this.byMessage.get(replyTo) : undefined;
    if (replyTo === undefined) {
      const open = [...this.pending.values()].filter((p) => p.messageIds.length > 0);
      if (open.length === 1) pending = open[0];
    }
    if (!pending) return;
    const value = parseTextAnswer(pending.question, msg.text);
    if (value === undefined) {
      await this.retryPrompt(pending, msg.message_id, instructionFor(pending.question.kind, pending.question.options));
      return;
    }
    try {
      await onAnswer(pending.taskId, pending.questionId, { value, by: `telegram:${msg.from?.id ?? "unknown"}` });
      this.finish(pending.questionId);
      if (pending.question.kind === "code") await this.api("deleteMessage", { chat_id: this.cfg.chatId, message_id: msg.message_id }).catch(() => undefined);
    } catch (err) {
      await this.retryPrompt(pending, msg.message_id, `Could not record the answer: ${errorMessage(err)}`);
    }
  }

  private async retryPrompt(pending: Pending, replyTo: number, text: string): Promise<void> {
    const sent = await this.api<{ message_id: number }>("sendMessage", { chat_id: this.cfg.chatId, text: escapeHtml(text), parse_mode: "HTML", reply_to_message_id: replyTo }).catch(() => undefined);
    if (sent) this.trackMessage(pending, sent.message_id);
  }

  private trackMessage(pending: Pending, messageId: number): void {
    if (this.pending.get(pending.questionId) !== pending) return;
    pending.messageIds.push(messageId);
    this.byMessage.set(messageId, pending);
  }

  private finish(questionId: string): void {
    const pending = this.pending.get(questionId);
    this.pending.delete(questionId);
    for (const id of pending?.messageIds ?? []) this.byMessage.delete(id);
    for (const [key, target] of this.callbacks) if (target.questionId === questionId) this.callbacks.delete(key);
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, p] of this.pending) if (p.expiresAt < now) this.finish(id);
    for (const [key, t] of this.callbacks) if (t.expiresAt < now) this.callbacks.delete(key);
  }

  private async api<T = unknown>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    this.token ??= await this.deps.resolveSecret(this.cfg.botToken);
    if (!this.token) throw new Error("telegram bot token is not configured");
    const doFetch = this.deps.fetch ?? fetch;
    let res: Response;
    try {
      res = await doFetch(`https://api.telegram.org/bot${this.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(`telegram ${method} request failed: ${(err as { cause?: { code?: string } }).cause?.code ?? "network error"}`, { cause: err });
    }
    const json = (await res.json().catch(() => undefined)) as { ok?: boolean; result?: T; description?: string } | undefined;
    if (!res.ok || !json?.ok) throw new Error(`telegram ${method} failed: ${json?.description ?? `HTTP ${res.status}`}`);
    return json.result as T;
  }
}
