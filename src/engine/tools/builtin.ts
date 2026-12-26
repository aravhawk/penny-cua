import { z } from "zod";
import type { RunnerContext, TaskResult, TaskSpec, ToolDefinition, ToolResult } from "../../types.js";
import { errorMessage } from "../../util/errors.js";
import { QuestionCancelledError, QuestionTimeoutError } from "../hitl.js";
import { validateLoose } from "./json-schema.js";

export interface BuiltinHooks {
  /** Called once with an accepted result; ends the run. */
  onFinish(result: TaskResult): void;
  onProgress(text: string): void;
  /** Ids of artifacts that exist for the task. */
  artifactIds(): string[];
}

const MAX_SCHEMA_REJECTIONS = 2;
const MIME_BY_EXT: Record<string, string> = {
  json: "application/json",
  csv: "text/csv",
  md: "text/markdown",
  html: "text/html",
  txt: "text/plain",
  xml: "application/xml",
};

/** Phrases that send the human to the browser itself; meaningless when it runs headless on another machine. */
const POINTS_AT_BROWSER = /\b(?:browser|chrome|chromium)\s+(?:window|tab)\b|\b(?:in|on|from|using|into)\s+(?:this|the|that)\s+(?:browser|window|tab)\b|\bthis\s+window\b|\b(?:in|on|from|using|into|to|switch\s+to)\s+(?:the\s+|this\s+|that\s+)?(?:current|active|open|same|other|new|opened|first|second|last)\s+(?:browser\s+)?(?:tab|window)\b|\b(?:this|that|current|active)\s+tab\b/i;

/** Whether a question asks the human to act in the browser window (only possible when the browser is headed). */
export function pointsAtBrowser(prompt: string): boolean {
  return POINTS_AT_BROWSER.test(prompt);
}

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

/** Agents often pass the result as a JSON string; a string that parses to an object or array is the object or array. Only a schema that asks for a string keeps it as text. */
function coerceData(data: unknown, schema: Record<string, unknown> | undefined): unknown {
  const type = schema?.["type"];
  if (typeof data !== "string" || type === "string" || (Array.isArray(type) && type.includes("string"))) return data;
  const trimmed = data.trim();
  if (!/^[[{]/.test(trimmed)) return data;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return data;
  }
}

/**
 * Tools every task gets: ask_human, finish_task, save_artifact, take_screenshot_artifact and
 * report_progress. They are served to the agent through the "penny" MCP relay.
 */
export function createBuiltinTools(ctx: RunnerContext, spec: TaskSpec, hooks: BuiltinHooks): ToolDefinition[] {
  let schemaRejections = 0;
  let finished = false;

  const headless = ctx.headless === true;
  const askHuman: ToolDefinition = {
    name: "ask_human",
    description:
      "Pause and ask the human (or the calling agent) for something only they can provide: a 2FA/SMS/email code you cannot read yourself, " +
      "'tap Yes on your phone' style approvals, a choice between options, or missing information. Blocks until answered. Never ask for passwords or card numbers. " +
      (headless
        ? "The browser is headless: the human cannot see or use it, so never ask them to act in the browser window."
        : "The human can see the live browser window."),
    input: {
      kind: z.enum(["code", "approval", "choice", "text"]).describe("code: a one-time code; approval: a physical step the human does (answer: done/cannot); choice: pick one of options; text: free text"),
      prompt: z.string().min(3).max(1000).describe("What you need, in one or two short sentences. Never include secrets."),
      options: z.array(z.string().min(1).max(200)).max(12).optional().describe("Required for kind=choice"),
      timeout_sec: z.number().int().min(10).max(86_400).optional().describe("Only to wait longer than the default"),
      include_screenshot: z.boolean().optional().describe("Attach a screenshot of the page to help the human"),
    },
    async handler(args) {
      const kind = args["kind"] as "code" | "approval" | "choice" | "text";
      const options = args["options"] as string[] | undefined;
      if (kind === "choice" && (!options || options.length < 2)) return text("kind=choice needs at least two options", true);
      const prompt = String(args["prompt"]);
      if (headless && (pointsAtBrowser(prompt) || (options ?? []).some(pointsAtBrowser))) {
        return text(
          "Not asked: the browser runs headless, so the human has no browser window to look at or use. Ask again without pointing them at the browser: " +
            "ask for the code, answer or approval itself, or set include_screenshot so they can see the page.",
          true,
        );
      }
      try {
        const answer = await ctx.ask({
          kind,
          prompt,
          ...(options ? { options } : {}),
          // A human needs time to see a question: an agent may wait longer than the configured default, never shorter.
          ...(typeof args["timeout_sec"] === "number" && args["timeout_sec"] > ctx.config.limits.questionTimeoutSec ? { timeoutSec: args["timeout_sec"] } : {}),
          ...(args["include_screenshot"] === true ? { includeScreenshot: true } : {}),
        });
        if (kind === "approval") return text(answer.value === "done" || answer.value === "approved" ? "The human completed the step." : "The human says they cannot do it.");
        return text(`Answer: ${answer.value}`);
      } catch (err) {
        if (err instanceof QuestionTimeoutError) {
          return text(
            `No answer within ${err.timeoutSec}s. Continue without it, or call finish_task with outcome "partial" or "failure" saying what you needed. ` +
              "The browser stays open on this page, so the caller can continue this task (resumeFrom) once they have the answer.",
            true,
          );
        }
        if (err instanceof QuestionCancelledError) return text(`The question was cancelled: ${err.message}`, true);
        return text(`Could not ask: ${errorMessage(err)}`, true);
      }
    },
  };

  const finishTask: ToolDefinition = {
    name: "finish_task",
    description:
      "Call exactly once when the task is done or cannot be completed. Ends the run. summary: what happened in 1-3 sentences. data: the extracted result as JSON" +
      (spec.outputSchema ? " matching the required output schema." : " (only if the task asked for data)."),
    input: {
      outcome: z.enum(["success", "failure", "partial"]),
      summary: z.string().min(1).max(4000),
      data: z.unknown().optional(),
      artifact_ids: z.array(z.string()).max(50).optional().describe("Ids of saved artifacts the caller should look at"),
    },
    async handler(args) {
      if (finished) return text("The task is already finished.");
      const data = coerceData(args["data"], spec.outputSchema);
      if (spec.outputSchema && args["outcome"] === "success") {
        const issues = data === undefined ? ["$: data is required"] : validateLoose(spec.outputSchema, data);
        if (issues.length > 0 && schemaRejections < MAX_SCHEMA_REJECTIONS) {
          schemaRejections += 1;
          return text(`data does not match the output schema: ${issues.join("; ")}. Fix it and call finish_task again.`, true);
        }
        if (issues.length > 0) ctx.log("warn", `finish_task data does not match outputSchema: ${issues.join("; ")}`);
      }
      const known = new Set(hooks.artifactIds());
      const requested = (args["artifact_ids"] as string[] | undefined) ?? [];
      const artifactIds = requested.filter((id) => known.has(id));
      finished = true;
      hooks.onFinish({
        outcome: args["outcome"] as TaskResult["outcome"],
        summary: String(args["summary"]),
        ...(data !== undefined ? { data } : {}),
        artifactIds,
        ...(args["outcome"] === "failure" ? { error: String(args["summary"]) } : {}),
      });
      const dropped = requested.length - artifactIds.length;
      return text(dropped > 0 ? `Task finished. ${dropped} unknown artifact id(s) were ignored.` : "Task finished. Stop now.");
    },
  };

  const saveArtifact: ToolDefinition = {
    name: "save_artifact",
    description: "Save named text or JSON (extracted data, a table, notes) as a task artifact. Returns the artifact id; pass ids to finish_task.",
    input: {
      name: z.string().min(1).max(100).describe("File name, e.g. results.json"),
      content: z.string().max(2_000_000).optional().describe("Text content"),
      data: z.unknown().optional().describe("JSON value (used when content is omitted)"),
      mime: z.string().max(100).optional(),
    },
    async handler(args) {
      const name = String(args["name"]);
      const content = args["content"];
      const fromData = typeof content !== "string";
      if (fromData && args["data"] === undefined) return text("Provide content or data", true);
      const ext = name.split(".").pop()?.toLowerCase() ?? "";
      const mime = typeof args["mime"] === "string" ? args["mime"] : fromData ? "application/json" : (MIME_BY_EXT[ext] ?? "text/plain");
      const payload = fromData ? JSON.stringify(args["data"], null, 2) : content;
      const ref = await ctx.saveArtifact({ name, kind: fromData ? "data" : "file", mime, data: payload });
      return text(`Saved artifact ${ref.id} (${ref.name}, ${ref.bytes} bytes)`);
    },
  };

  const screenshot: ToolDefinition = {
    name: "take_screenshot_artifact",
    description: "Save a screenshot of the current page as an artifact (evidence for the caller). Does not return the image; use snapshots to read the page.",
    input: { name: z.string().max(100).optional() },
    async handler(args) {
      const png = await ctx.browser.screenshot();
      const name = typeof args["name"] === "string" && args["name"] ? args["name"] : "screenshot.png";
      const ref = await ctx.saveArtifact({ name: name.endsWith(".png") ? name : `${name}.png`, kind: "screenshot", mime: "image/png", data: png });
      return text(`Saved screenshot artifact ${ref.id}`);
    },
  };

  const reportProgress: ToolDefinition = {
    name: "report_progress",
    description: "Optional one-line status for the caller (for example 'logged in, opening billing page'). Cheap; use at most every few steps.",
    input: { message: z.string().min(1).max(200) },
    async handler(args) {
      hooks.onProgress(String(args["message"]));
      return text("ok");
    },
  };

  return [askHuman, finishTask, saveArtifact, screenshot, reportProgress];
}
