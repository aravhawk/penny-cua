import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPrompt, loadSkills, BUILTIN_SKILLS_DIR } from "./prompt.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "skills-"));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const limits = { maxSteps: 80, timeoutSec: 1200 };

describe("buildPrompt", () => {
  it("covers role, snapshot-first browsing, secrets, HITL and the finish contract", () => {
    const text = buildPrompt({ spec: { prompt: "Find the price of X" }, limits });
    for (const needle of ["snapshot", "@e12", "finish_task", "ask_human", "Never ask for, read, type or print passwords", "Find the price of X"]) expect(text).toContain(needle);
    expect(text).not.toContain("# Desktop");
  });

  it("stays within the prompt budget with every shipped skill", () => {
    const text = buildPrompt({
      spec: { prompt: "Do a thing on a site", startUrl: "https://example.com", allowedDomains: ["example.com"], outputSchema: { type: "object", properties: { a: { type: "string" } } }, desktop: true },
      limits: { ...limits, budgetUsd: 0.5 },
      desktop: { available: true, platform: "linux", session: "wayland", pointerInput: false, semanticActions: true, notes: ["Use element names."] },
    });
    expect(text.length).toBeLessThan(14_000);
  });

  it("adds task details, limits, schema, desktop notes, resume and recovery context last", () => {
    const text = buildPrompt({
      spec: { prompt: "Do it", startUrl: "https://a.test", allowedDomains: ["a.test"], outputSchema: { type: "object" } },
      limits: { maxSteps: 12, timeoutSec: 300, budgetUsd: 0.25 },
      desktop: { available: true, platform: "linux", session: "wayland", pointerInput: false, semanticActions: true, notes: ["Wayland: no pixel input."] },
      resume: { taskId: "task_old", prompt: "Earlier", summary: "Result", sessionRestored: false },
      recovery: { unansweredQuestion: "Which code?" },
    });
    expect(text).toContain("Start at: https://a.test");
    expect(text).toContain("at most 12 tool calls, 5 min wall clock, $0.25 budget");
    expect(text).toContain('"type":"object"');
    expect(text).toContain("# Desktop");
    expect(text).toContain("semantic accessibility actions only");
    expect(text).toContain("Wayland: no pixel input.");
    expect(text).toContain("session not restorable");
    expect(text).toContain("Which code?");
    expect(text.indexOf("# Task")).toBeGreaterThan(text.indexOf("# Role"));
  });
});

describe("loadSkills", () => {
  it("ships core, browser, desktop and hitl skills", () => {
    const skills = loadSkills({ builtinDir: BUILTIN_SKILLS_DIR, includeDesktop: true });
    expect(skills.length).toBeGreaterThanOrEqual(4);
    expect(loadSkills({ builtinDir: BUILTIN_SKILLS_DIR, includeDesktop: false }).length).toBe(skills.length - 1);
  });

  it("lets user files override, disable and extend shipped skills, in a stable order", () => {
    const builtin = tmp();
    const user = tmp();
    for (const [name, body] of Object.entries({ core: "CORE", browser: "BROWSER", identity: "IDENTITY", zeta: "ZETA" })) writeFileSync(join(builtin, `${name}.md`), body);
    writeFileSync(join(user, "browser.md"), "MY BROWSER");
    writeFileSync(join(user, "identity.md"), "");
    writeFileSync(join(user, "alpha.md"), "ALPHA");
    expect(loadSkills({ builtinDir: builtin, userDir: user, includeDesktop: false })).toEqual(["CORE", "MY BROWSER", "ALPHA", "ZETA"]);
  });

  it("tolerates a missing user directory", () => {
    const missing = join(tmp(), "nope");
    mkdirSync(join(missing, ".."), { recursive: true });
    expect(loadSkills({ builtinDir: BUILTIN_SKILLS_DIR, userDir: missing, includeDesktop: false }).length).toBeGreaterThan(0);
  });
});

describe("task constraints in the agent prompt", () => {
  it.each([10, 90])("states the exact %i-second deadline", (timeoutSec) => {
    const text = buildPrompt({ spec: { prompt: "p" }, limits: { ...limits, timeoutSec } });
    expect(text).toContain(`${timeoutSec} sec wall clock`);
  });

  it("omits desktop instructions when the task opts out on a capable host", () => {
    const text = buildPrompt({
      spec: { prompt: "p", desktop: false },
      limits,
      desktop: { available: true, platform: "linux", session: "x11", pointerInput: true, semanticActions: true, notes: [] },
    });
    expect(text).not.toContain("# Desktop");
    expect(text).not.toContain("Desktop session:");
  });
});
