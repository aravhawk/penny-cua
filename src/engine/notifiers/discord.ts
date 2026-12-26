import type { Config } from "../../config/schema.js";
import type { Answer, Notifier, Question, Task } from "../../types.js";
import { errorMessage } from "../../util/errors.js";
import { sleep as defaultSleep } from "../../util/time.js";
import { doneLines, instructionFor, parseTextAnswer, questionLines } from "./format.js";
import type { NotifierDeps } from "./index.js";
import { truncate } from "../../util/text.js";

type DiscordConfig = NonNullable<Config["notifiers"]["discord"]>;
type OnAnswer = (taskId: string, questionId: string, answer: Answer) => Promise<void>;

interface Pending {
  taskId: string;
  questionId: string;
  question: Pick<Question, "kind" | "options">;
  messageId?: string;
  expiresAt: number;
}

interface DiscordMessage {
  id: string;
  content: string;
  author: { id: string; bot?: boolean };
  message_reference?: { message_id?: string };
}

const API = "https://discord.com/api/v10";
const BUSY_POLL_MS = 3000;
const IDLE_POLL_MS = 15_000;
const MESSAGE_LIMIT = 1900;

const compareIds = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

/**
 * Discord notifier. Outbound messages go through a channel webhook (notify-only). When a bot token and
 * channel id are configured it also polls the channel and treats a reply to a question message (or, when
 * only one question is open, any message) as the answer. Without `allowedUserIds` anyone who can post in
 * that channel can answer, so keep the channel private. Webhook URLs and bot tokens are never logged.
 */
export class DiscordNotifier implements Notifier {
  readonly name = "discord";
  private abort: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly cfg: DiscordConfig,
    private readonly deps: NotifierDeps,
  ) {}

  async notifyQuestion(task: Task, question: Question): Promise<void> {
    try {
      this.prune();
      const text = [...questionLines(task, question), "", instructionFor(question.kind, question.options)].join("\n");
      const message = await this.postWebhook(text);
      this.pending.set(question.id, { taskId: task.id, questionId: question.id, question, ...(message?.id ? { messageId: message.id } : {}), expiresAt: Date.parse(question.expiresAt) });
    } catch (err) {
      this.deps.logger.warn("discord notifyQuestion failed", { error: errorMessage(err) });
    }
  }

  async notifyDone(task: Task): Promise<void> {
    try {
      await this.postWebhook(doneLines(task).join("\n"));
    } catch (err) {
      this.deps.logger.warn("discord notifyDone failed", { error: errorMessage(err) });
    }
  }

  async start(onAnswer: OnAnswer): Promise<void> {
    if (this.loop || !this.cfg.botToken || !this.cfg.channelId) return;
    this.abort = new AbortController();
    this.loop = this.poll(onAnswer, this.abort.signal);
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    await this.loop?.catch(() => undefined);
    this.loop = undefined;
    this.abort = undefined;
  }

  private async postWebhook(content: string): Promise<{ id?: string } | undefined> {
    const url = await this.deps.resolveSecret(this.cfg.webhookUrl);
    if (!url) throw new Error("discord webhook URL is not configured");
    const doFetch = this.deps.fetch ?? fetch;
    const res = await doFetch(`${url}${url.includes("?") ? "&" : "?"}wait=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: truncate(content, MESSAGE_LIMIT), allowed_mentions: { parse: [] } }),
    }).catch(() => {
      throw new Error("discord webhook request failed");
    });
    if (!res.ok) throw new Error(`discord webhook failed: HTTP ${res.status}`);
    return (await res.json().catch(() => undefined)) as { id?: string } | undefined;
  }

  private async poll(onAnswer: OnAnswer, signal: AbortSignal): Promise<void> {
    const sleep = this.deps.sleep ?? defaultSleep;
    if (!this.cfg.botToken) return;
    let token: string | undefined;
    let lastId: string | undefined;
    while (!signal.aborted) {
      let waitMs = this.pending.size > 0 ? BUSY_POLL_MS : IDLE_POLL_MS;
      try {
        if (!token) token = await this.deps.resolveSecret(this.cfg.botToken).catch(() => undefined);
        if (signal.aborted) return;
        if (!token) throw new Error("discord bot token is unavailable");
        // A question can already have replies by the time the first poll succeeds.
        const limit = lastId === undefined && this.pending.size === 0 ? 1 : 50;
        const messages = await this.fetchMessages(token, lastId, limit, signal);
        waitMs = messages.retryAfterMs ?? waitMs;
        const ordered = [...messages.items].sort((a, b) => compareIds(a.id, b.id));
        for (const msg of ordered) {
          if (lastId === undefined || compareIds(msg.id, lastId) > 0) lastId = msg.id;
          await this.handle(msg, onAnswer).catch((err: unknown) => this.deps.logger.warn("discord message failed", { error: errorMessage(err) }));
        }
      } catch (err) {
        if (signal.aborted) return;
        this.deps.logger.warn("discord polling failed", { error: errorMessage(err) });
        waitMs = 10_000;
      }
      await sleep(waitMs, signal).catch(() => undefined);
    }
  }

  private async fetchMessages(token: string, after: string | undefined, limit: number, signal: AbortSignal): Promise<{ items: DiscordMessage[]; retryAfterMs?: number }> {
    const doFetch = this.deps.fetch ?? fetch;
    const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
    const res = await doFetch(`${API}/channels/${this.cfg.channelId}/messages?${query}`, { headers: { authorization: `Bot ${token}` }, signal }).catch((err: unknown) => {
      if (signal.aborted) throw err;
      throw new Error("discord request failed");
    });
    if (res.status === 429) {
      const body = (await res.json().catch(() => ({}))) as { retry_after?: number };
      return { items: [], retryAfterMs: Math.ceil((body.retry_after ?? 5) * 1000) };
    }
    if (!res.ok) throw new Error(`discord messages failed: HTTP ${res.status}`);
    return { items: (await res.json()) as DiscordMessage[] };
  }

  private async handle(msg: DiscordMessage, onAnswer: OnAnswer): Promise<void> {
    this.prune();
    if (msg.author.bot) return;
    if (this.cfg.allowedUserIds.length > 0 && !this.cfg.allowedUserIds.includes(msg.author.id)) return;
    const open = [...this.pending.values()];
    const ref = msg.message_reference?.message_id;
    const target = ref ? open.find((p) => p.messageId === ref) : open.length === 1 ? open[0] : undefined;
    if (!target) return;
    // A poll may include unrelated chat from before the question was posted.
    if (!ref && (!target.messageId || compareIds(msg.id, target.messageId) <= 0)) return;
    const value = parseTextAnswer(target.question, msg.content);
    if (value === undefined) return;
    await onAnswer(target.taskId, target.questionId, { value, by: `discord:${msg.author.id}` });
    this.pending.delete(target.questionId);
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, p] of this.pending) if (p.expiresAt < now) this.pending.delete(id);
  }
}
