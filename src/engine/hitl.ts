import type { Answer, NewQuestion, Question, QuestionKind, Task, TaskEventBody } from "../types.js";
import { ConflictError, InvalidInputError, NotFoundError, PennyError } from "../util/errors.js";
import { newId } from "../util/ids.js";

/** Thrown into the agent's tool call when nobody answered in time. */
export class QuestionTimeoutError extends PennyError {
  constructor(readonly timeoutSec: number) {
    super(`no answer within ${timeoutSec}s`, "question_timeout", 408);
  }
}

/** Thrown into the agent's tool call when the task ends while a question is open. */
export class QuestionCancelledError extends PennyError {
  constructor(reason: string) {
    super(reason, "question_cancelled", 409);
  }
}

/** What the broker needs from the engine; keeps the broker free of persistence concerns. */
export interface HitlHost {
  getTask(id: string): Task | undefined;
  /** Mutate + persist + announce a task change. */
  update(id: string, mutate: (task: Task) => void): Task;
  emit(taskId: string, body: TaskEventBody): void;
  /** Fan out to notifiers and the callback webhook. */
  onQuestion(task: Task, question: Question): void;
  /** Capture a screenshot artifact for a question; returns the artifact id. */
  screenshot?(taskId: string): Promise<string | undefined>;
  /** Called with the time spent waiting once a question is resolved (to extend the task deadline). */
  waited(taskId: string, ms: number): void;
}

interface Pending {
  question: Question;
  resolve(answer: Answer): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
  startedAt: number;
}

const APPROVAL_VALUES: Record<QuestionKind, readonly string[] | undefined> = {
  approval: ["done", "cannot", "approved", "denied"],
  payment: ["approved", "denied"],
  code: undefined,
  text: undefined,
  choice: undefined,
};
const MAX_ANSWER_CHARS = 4000;
/** Longest delay a Node timer takes; anything above it fires after 1 ms, which would expire a question at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** Check an answer against its question and return the normalized form. */
export function validateAnswer(question: Question, answer: Answer, now = Date.now()): Answer {
  if (Date.parse(question.expiresAt) < now) throw new ConflictError("question has expired");
  const raw = typeof answer.value === "string" ? answer.value : "";
  const value = raw.trim();
  if (!value) throw new InvalidInputError("answer value must not be empty");
  if (value.length > MAX_ANSWER_CHARS) throw new InvalidInputError(`answer is longer than ${MAX_ANSWER_CHARS} characters`);
  const allowed = APPROVAL_VALUES[question.kind];
  if (allowed) {
    const lower = value.toLowerCase();
    if (!allowed.includes(lower)) throw new InvalidInputError(`answer for a ${question.kind} question must be one of: ${allowed.join(", ")}`);
    return { ...answer, value: lower };
  }
  if (question.kind === "choice") {
    const options = question.options ?? [];
    const match = options.find((o) => o === value) ?? options.find((o) => o.toLowerCase() === value.toLowerCase());
    if (!match) throw new InvalidInputError(`answer must be one of: ${options.join(", ")}`);
    return { ...answer, value: match };
  }
  return { ...answer, value };
}

/**
 * Human-in-the-loop broker. `ask` parks the task in waiting_input and resolves with the answer;
 * `answer` is called by the server, CLI, notifiers or webhook replies. One question per task is
 * open at a time (parallel asks are queued in order).
 */
export class HitlBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly host: HitlHost,
    private readonly defaultTimeoutSec: number,
    private readonly now: () => number = Date.now,
  ) {}

  pendingQuestion(taskId: string): Question | undefined {
    return this.pending.get(taskId)?.question;
  }

  /** An aborted signal withdraws the question: it rejects with QuestionCancelledError and the task resumes. */
  ask(taskId: string, input: NewQuestion, opts: { signal?: AbortSignal } = {}): Promise<Answer> {
    const prev = this.chains.get(taskId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.askNow(taskId, input, opts.signal));
    this.chains.set(taskId, run.catch(() => undefined));
    return run;
  }

  answer(taskId: string, questionId: string, answer: Answer): Task {
    const pending = this.pending.get(taskId);
    if (!pending) throw this.host.getTask(taskId) ? new ConflictError("task has no open question") : new NotFoundError(`task ${taskId}`);
    if (pending.question.id !== questionId) throw new ConflictError("question id does not match the open question");
    const normalized = validateAnswer(pending.question, answer, this.now());
    this.settle(taskId, pending);
    this.host.emit(taskId, { type: "answer", questionId, by: normalized.by });
    const task = this.resume(taskId, pending);
    pending.resolve(normalized);
    return task;
  }

  /** Fail the open question (task cancelled, timed out, ...). */
  cancel(taskId: string, reason: string): void {
    const pending = this.pending.get(taskId);
    if (!pending) return;
    this.settle(taskId, pending);
    pending.reject(new QuestionCancelledError(reason));
  }

  private async askNow(taskId: string, input: NewQuestion, signal?: AbortSignal): Promise<Answer> {
    if (signal?.aborted) throw new QuestionCancelledError("question withdrawn");
    const task = this.host.getTask(taskId);
    if (!task) throw new NotFoundError(`task ${taskId}`);
    if (task.status !== "running") throw new ConflictError(`task is ${task.status}, cannot ask a question`);
    if (input.kind === "choice" && (!input.options || input.options.length === 0)) throw new InvalidInputError("choice questions need options");
    if (input.kind === "payment" && !input.payment) throw new InvalidInputError("payment questions need payment details");

    const timeoutSec = input.timeoutSec ?? this.defaultTimeoutSec;
    const createdAt = new Date(this.now());
    const screenshotArtifactId = input.includeScreenshot ? await this.host.screenshot?.(taskId).catch(() => undefined) : undefined;
    // The capture is the only await before the question opens: the caller may have withdrawn it, or the task ended, meanwhile.
    if (signal?.aborted) throw new QuestionCancelledError("question withdrawn");
    const current = this.host.getTask(taskId);
    if (!current || current.status !== "running") throw new ConflictError(`task is ${current?.status ?? "gone"}, cannot ask a question`);
    const question: Question = {
      id: newId("q"),
      taskId,
      kind: input.kind,
      prompt: input.prompt,
      ...(input.options ? { options: input.options } : {}),
      ...(input.payment ? { payment: input.payment } : {}),
      ...(screenshotArtifactId ? { screenshotArtifactId } : {}),
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + timeoutSec * 1000).toISOString(),
    };

    return new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => {
        const open = this.pending.get(taskId);
        if (!open || open.question.id !== question.id) return;
        this.settle(taskId, open);
        this.host.emit(taskId, {
          type: "log",
          level: "warn",
          text: `question ${question.id} expired after ${timeoutSec}s without an answer; the agent was told to go on without it (raise limits.questionTimeoutSec to wait longer)`,
        });
        this.resume(taskId, open);
        reject(new QuestionTimeoutError(timeoutSec));
      }, Math.min(timeoutSec * 1000, MAX_TIMER_MS));
      timer.unref();
      signal?.addEventListener(
        "abort",
        () => {
          const open = this.pending.get(taskId);
          if (!open || open.question.id !== question.id) return;
          this.settle(taskId, open);
          this.resume(taskId, open);
          reject(new QuestionCancelledError("question withdrawn"));
        },
        { once: true },
      );
      this.pending.set(taskId, { question, resolve, reject, timer, startedAt: this.now() });
      const updated = this.host.update(taskId, (t) => {
        t.status = "waiting_input";
        t.pendingQuestion = question;
      });
      this.host.emit(taskId, { type: "question", question });
      this.host.onQuestion(updated, question);
    });
  }

  private settle(taskId: string, pending: Pending): void {
    clearTimeout(pending.timer);
    this.pending.delete(taskId);
  }

  private resume(taskId: string, pending: Pending): Task {
    this.host.waited(taskId, this.now() - pending.startedAt);
    const current = this.host.getTask(taskId);
    if (!current || current.status !== "waiting_input") return current as Task;
    return this.host.update(taskId, (t) => {
      t.status = "running";
      delete t.pendingQuestion;
    });
  }
}
