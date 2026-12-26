import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { AcpConnection } from "../engine/acp/client.js";
import type { ResolvedAgent } from "../engine/acp/presets.js";
import type { Logger } from "../util/logger.js";

const PROMPT = [
  "You are the eyes of a browser agent. The screenshot has numbered labels [N] drawn on interactive elements; label N is the element @eN.",
  "Answer in at most 60 words. Name elements by @ref (for example @e7) or describe what you see; never give pixel coordinates. Do not use any tools.",
].join(" ");

export interface VisionHelperOptions {
  /** The agent that serves the helper model (command-code), not necessarily the task's agent. */
  agent: ResolvedAgent;
  model: string;
  cwd: string;
  logger: Logger;
  redact: (text: string) => string;
  timeoutMs: number;
  /** Test seam. */
  open?: typeof AcpConnection.open;
}

export interface VisionAnswer {
  text: string;
  /** Dollars the helper's agent reported for this call, or 0 when it reports none. */
  costUsd: number;
}

/**
 * Asks a small vision model about a screenshot in its own ACP session, apart from the task's agent,
 * so the task's transcript and cache stay append-only. One process serves every call of a task;
 * each call is a fresh session, so earlier screenshots never pile up in its context.
 */
export class VisionHelper {
  private conn: AcpConnection | undefined;
  private pending = Promise.resolve();
  private closed = false;
  private text = "";
  private cumulativeCost = 0;

  constructor(private readonly opts: VisionHelperOptions) {}

  private onUpdate = (update: SessionUpdate): void => {
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") this.text += update.content.text;
    if (update.sessionUpdate === "usage_update" && update.cost?.currency.toUpperCase() === "USD") this.cumulativeCost = update.cost.amount;
  };

  ask(png: Buffer, question: string): Promise<VisionAnswer> {
    // The connection routes updates for one active session. Keep each look together, even
    // when the browser issues parallel tool calls, and let the next look run after a failure.
    const answer = this.pending.then(() => this.askOnce(png, question));
    this.pending = answer.then(() => undefined, () => undefined);
    return answer;
  }

  private async askOnce(png: Buffer, question: string): Promise<VisionAnswer> {
    if (this.closed) throw new Error("vision helper closed");
    const { agent, model, cwd, logger, redact } = this.opts;
    const open = this.opts.open ?? AcpConnection.open;
    this.conn ??= await open({
      agent: { ...agent, model },
      cwd,
      model,
      logger,
      redact,
      permission: { policy: "deny-all", mcpServerNames: [], taskDir: cwd },
      onUpdate: this.onUpdate,
    });
    if (this.closed) {
      await this.close();
      throw new Error("vision helper closed");
    }
    const conn = this.conn;
    const session = await conn.startSession({ mcpServers: [], cwd });
    // ACP usage is cumulative within a session, and each look starts a new one.
    this.cumulativeCost = 0;
    this.text = "";
    await conn.applyModel(model, session.configOptions);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`vision helper timed out after ${this.opts.timeoutMs / 1000}s`)), this.opts.timeoutMs);
    });
    try {
      await Promise.race([conn.prompt(`${PROMPT}\n${question}`, [png]), timeout]);
    } catch (err) {
      await conn.cancel().catch(() => undefined);
      throw err;
    } finally {
      clearTimeout(timer);
    }
    return { text: redact(this.text.trim()), costUsd: Math.max(0, this.cumulativeCost) };
  }

  async close(): Promise<void> {
    this.closed = true;
    const conn = this.conn;
    this.conn = undefined;
    await conn?.close().catch(() => undefined);
  }
}
