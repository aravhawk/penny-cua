import type { Answer, Question, QuestionKind, Task } from "../../types.js";
import { truncate } from "../../util/text.js";

const SUMMARY_CHARS = 1500;

/** Plain-text body of a question notification (channel-specific markup is added by the notifier). */
export function questionLines(task: Task, question: Question): string[] {
  const lines = [`penny-cua needs input (${task.id})`, `Task: ${truncate(task.spec.prompt.replace(/\s+/g, " "), 120)}`, "", question.prompt];
  if (question.payment) {
    const { amount, currency, merchant, url, approvalUrl } = question.payment;
    lines.push(`Payment: ${amount} ${currency}${merchant ? ` at ${merchant}` : ""}${url ? ` (${url})` : ""}`);
    if (approvalUrl) lines.push(`Approve in Link: ${approvalUrl}`);
  }
  return lines;
}

export function doneLines(task: Task): string[] {
  const result = task.result;
  const lines = [`Task ${task.id} ${task.status.replace("_", " ")}`];
  if (result) lines.push(`Outcome: ${result.outcome}`, truncate(result.summary, SUMMARY_CHARS));
  else if (task.error) lines.push(truncate(task.error, SUMMARY_CHARS));
  lines.push(`Cost: $${task.usage.costUsd.toFixed(4)} (${task.usage.costSource}), ${task.usage.steps} steps`);
  return lines;
}

export function buttonsFor(question: Question): Array<{ label: string; value: string }> | undefined {
  switch (question.kind) {
    case "choice":
      return (question.options ?? []).map((o) => ({ label: o, value: o }));
    case "approval":
      return [
        { label: "Done", value: "done" },
        { label: "Can't do it", value: "cannot" },
      ];
    case "payment":
      return [
        { label: "Approve", value: "approved" },
        { label: "Deny", value: "denied" },
      ];
    default:
      return undefined;
  }
}

export function instructionFor(kind: QuestionKind, options?: string[]): string {
  switch (kind) {
    case "code":
    case "text":
      return "Reply to this message with the value.";
    case "choice":
      return `Reply with the number or text of one option:\n${(options ?? []).map((o, i) => `${i + 1}. ${o}`).join("\n")}`;
    case "approval":
      return 'Reply "done" once finished, or "cannot".';
    case "payment":
      return 'Payments are approved in the Link app, not here. Reply "approve" to re-check once you have, or "deny" to cancel.';
  }
}

/** Turn free text typed by a human into an Answer value for the question, or undefined when it does not fit. */
export function parseTextAnswer(question: Pick<Question, "kind" | "options">, text: string): Answer["value"] | undefined {
  const value = text.trim();
  if (!value) return undefined;
  switch (question.kind) {
    case "code":
    case "text":
      return value;
    case "choice": {
      const options = question.options ?? [];
      const index = /^\d+$/.test(value) ? Number(value) - 1 : -1;
      return options[index] ?? options.find((o) => o.toLowerCase() === value.toLowerCase());
    }
    case "approval":
      return ["done", "cannot"].includes(value.toLowerCase()) ? value.toLowerCase() : undefined;
    case "payment": {
      const v = value.toLowerCase();
      if (["approve", "approved", "yes"].includes(v)) return "approved";
      if (["deny", "denied", "no"].includes(v)) return "denied";
      return undefined;
    }
  }
}
