import { z } from "zod";
import type { RunnerContext, ToolDefinition, ToolResult } from "../types.js";
import { errorMessage } from "../util/errors.js";

export function textResult(text: string, structured?: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], ...(structured ? { structured } : {}) };
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** A failure the agent should read and act on (as opposed to a bug). Thrown inside tool handlers. */
export class ToolFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolFailure";
  }
}

interface ToolSpec<S extends z.ZodRawShape> {
  name: string;
  description: string;
  input: S;
  run(args: z.infer<z.ZodObject<S>>): Promise<ToolResult>;
}

/**
 * Wraps a handler with argument validation, error conversion and output redaction.
 * Every text the agent receives passes through the task redactor, so a driver or library error that
 * happens to echo a secret still cannot leak it.
 */
export function defineTool<S extends z.ZodRawShape>(ctx: RunnerContext, spec: ToolSpec<S>): ToolDefinition {
  const parser = z.object(spec.input);
  const scrub = (result: ToolResult): ToolResult => ({
    ...result,
    content: result.content.map((c) => (c.type === "text" && c.text !== undefined ? { ...c, text: ctx.redactor.redact(c.text) } : c)),
    ...(result.structured ? { structured: ctx.redactor.redactValue(result.structured) } : {}),
  });
  return {
    name: spec.name,
    description: spec.description,
    input: spec.input,
    async handler(args) {
      const parsed = parser.safeParse(args);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return errorResult(`Invalid arguments: ${issue?.path.join(".") || "input"} ${issue?.message ?? "is invalid"}`);
      }
      try {
        return scrub(await spec.run(parsed.data));
      } catch (err) {
        const message = ctx.redactor.redact(errorMessage(err));
        if (!(err instanceof ToolFailure)) ctx.log("warn", `${spec.name} failed: ${message}`);
        return errorResult(message);
      }
    },
  };
}
