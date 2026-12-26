import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DesktopCapabilities, TaskSpec } from "../types.js";

/** Skills shipped with the package (`prompts/*.md`), resolved relative to this file so src/ and dist/ both work. */
export const BUILTIN_SKILLS_DIR = fileURLToPath(new URL("../../prompts/", import.meta.url));

const SKILL_ORDER = ["core", "browser", "desktop", "hitl", "identity", "captcha", "payments"];

/** A skill is only worth its tokens when the tool it teaches is on offer. */
const SKILL_TOOL: Record<string, string> = { identity: "vault_search", captcha: "solve_captcha", payments: "request_payment" };

interface PromptLimits {
  maxSteps: number;
  timeoutSec: number;
  budgetUsd?: number;
}

export interface PromptInput {
  spec: TaskSpec;
  limits: PromptLimits;
  /** Directory with user skill overrides (`paths.skillsDir`). */
  skillsDir?: string;
  /** Overrides the shipped skills directory (tests). */
  builtinSkillsDir?: string;
  desktop?: DesktopCapabilities;
  /** Names of the penny tools offered to the agent; skills for absent tools are left out. All skills when omitted. */
  toolNames?: readonly string[];
  /** Set when continuing an earlier task. */
  resume?: { taskId: string; prompt: string; summary?: string; sessionRestored: boolean };
  /** Set when the daemon restarted mid-run and the task is being continued. */
  recovery?: { unansweredQuestion?: string };
}

function readSkills(dir: string): Map<string, string> {
  const skills = new Map<string, string>();
  if (!existsSync(dir)) return skills;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    skills.set(file.slice(0, -3), readFileSync(join(dir, file), "utf8").trim());
  }
  return skills;
}

/**
 * Load skills in a stable order. A file in the user's skills directory replaces the shipped one
 * with the same name (an empty file disables it); other user files are appended.
 */
export function loadSkills(opts: { builtinDir?: string; userDir?: string; includeDesktop: boolean; toolNames?: readonly string[] }): string[] {
  const merged = readSkills(opts.builtinDir ?? BUILTIN_SKILLS_DIR);
  if (opts.userDir) for (const [name, body] of readSkills(opts.userDir)) merged.set(name, body);
  if (!opts.includeDesktop) merged.delete("desktop");
  const { toolNames } = opts;
  if (toolNames) for (const [skill, tool] of Object.entries(SKILL_TOOL)) if (!toolNames.includes(tool)) merged.delete(skill);
  const ordered = [...SKILL_ORDER, ...[...merged.keys()].filter((k) => !SKILL_ORDER.includes(k)).sort()];
  return ordered.map((name) => merged.get(name)).filter((body): body is string => Boolean(body));
}

function describeDesktop(caps: DesktopCapabilities): string {
  const input = caps.pointerInput ? "pixel and keyboard input available" : "semantic accessibility actions only (no pointer/raw keyboard input)";
  return [`Desktop session: ${caps.session}; ${input}.`, ...caps.notes].join(" ");
}

/** Compose the first prompt of a task: skills, then the task-specific section last. */
export function buildPrompt(input: PromptInput): string {
  const { spec, limits } = input;
  const includeDesktop = spec.desktop !== false && (input.desktop?.available ?? spec.desktop === true);
  const skills = loadSkills({ builtinDir: input.builtinSkillsDir, userDir: input.skillsDir, includeDesktop, toolNames: input.toolNames });

  const task: string[] = ["# Task", spec.prompt.trim()];
  if (spec.startUrl) task.push(`Start at: ${spec.startUrl}`);
  if (spec.allowedDomains?.length) task.push(`You may only visit: ${spec.allowedDomains.join(", ")}`);
  const duration = limits.timeoutSec % 60 === 0 ? `${limits.timeoutSec / 60} min` : `${limits.timeoutSec} sec`;
  const limitParts = [`at most ${limits.maxSteps} tool calls`, `${duration} wall clock`];
  if (limits.budgetUsd !== undefined) limitParts.push(`$${limits.budgetUsd} budget`);
  task.push(`Limits (enforced, the run is stopped when exceeded): ${limitParts.join(", ")}. Finish early.`);
  if (spec.outputSchema) task.push(`When you finish with success, \`data\` must match this JSON Schema:\n${JSON.stringify(spec.outputSchema)}`);
  if (input.resume) {
    const { resume } = input;
    task.push(
      resume.sessionRestored
        ? `This continues earlier task ${resume.taskId}; your previous session was restored. New instruction above.`
        : `This continues earlier task ${resume.taskId} (session not restorable). Earlier request: ${resume.prompt.trim().slice(0, 600)}${resume.summary ? ` Earlier result: ${resume.summary.slice(0, 600)}` : ""}`,
    );
  }
  if (input.recovery) {
    task.push(
      "The daemon restarted while you were working; the browser may have been reset. Re-snapshot the page before acting." +
        (input.recovery.unansweredQuestion ? ` Your last question to the human got no recorded answer: "${input.recovery.unansweredQuestion}"` : ""),
    );
  }
  if (includeDesktop && input.desktop) task.push(describeDesktop(input.desktop));

  return [...skills, task.join("\n")].join("\n\n");
}
