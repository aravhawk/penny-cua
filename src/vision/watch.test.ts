import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import type { Detail, Shot } from "./capture.js";
import { PageWatch, type Look } from "./watch.js";

const result = (text: string, isError = false): CallToolResult => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
const BARREN = '- generic [ref=e1] clickable [onclick]\n- generic [ref=e2] clickable [onclick]';
const FORM = '- textbox "Email" [ref=e1]\n- button "Place order" [ref=e2]';
const SHOT: Shot = { data: "AAAA", mimeType: "image/png", legend: "legend" };

/** answers: what each look returns, in order (the last repeats); the string "shot" stands for a screenshot. */
function watch(taskIsVisual = false, answers: Array<string | undefined> = ["shot"]): { watch: PageWatch; looks: Array<[string, Detail]>; stuck: string[] } {
  const looks: Array<[string, Detail]> = [];
  const stuck: string[] = [];
  const queue = [...answers];
  return {
    looks,
    stuck,
    watch: new PageWatch({
      taskIsVisual,
      look: async (reason, _question, detail): Promise<Look | undefined> => {
        looks.push([reason, detail]);
        const next = queue.length > 1 ? queue.shift() : queue[0];
        return next === undefined ? undefined : next === "shot" ? { shot: SHOT } : { answer: next };
      },
      stuck: async (reason) => void stuck.push(reason),
    }),
  };
}

describe("PageWatch", () => {
  it("looks once per page state when the accessibility tree has nothing to pick, with a small screenshot", async () => {
    const w = watch();
    const hint = await w.watch.after("agent_browser_snapshot", {}, result(BARREN), BARREN);
    expect(hint?.text).toContain("[vision:");
    expect(hint?.shot).toBe(SHOT);
    expect(await w.watch.after("agent_browser_snapshot", {}, result(BARREN), BARREN)).toBeUndefined();
    expect(w.looks).toEqual([["empty tree", "low"]]);
  });

  it("looks at a visual task even when the tree has labels, and not at an ordinary one", async () => {
    const visual = watch(true);
    expect((await visual.watch.after("agent_browser_snapshot", {}, result(FORM), FORM))?.text).toContain("[vision:");
    expect(visual.looks).toEqual([["visual task", "low"]]);
    const plain = watch(false);
    expect(await plain.watch.after("agent_browser_snapshot", {}, result(FORM), FORM)).toBeUndefined();
    expect(plain.looks).toEqual([]);
  });

  it("ignores scoped and delta snapshots, which are not a page state", async () => {
    const w = watch();
    await w.watch.after("agent_browser_snapshot", { selector: "#a" }, result(BARREN), BARREN);
    await w.watch.after("agent_browser_snapshot", { delta: true }, result(BARREN), BARREN);
    expect(w.looks).toEqual([]);
  });

  it("passes a helper model's answer through as text, with no screenshot", async () => {
    const w = watch(false, ["@e2 is the red swatch"]);
    expect(await w.watch.after("agent_browser_snapshot", {}, result(BARREN), BARREN)).toEqual({ text: "[vision: @e2 is the red swatch]" });
  });

  it("gives a stuck agent a full-size second look at the same page state, then escalates if it stays stuck", async () => {
    const w = watch(true);
    await w.watch.after("agent_browser_snapshot", {}, result(FORM), FORM);
    const miss = result("not_found: no element @e9", true);
    expect(await w.watch.after("agent_browser_click", { selector: "@e9" }, miss, FORM)).toBeUndefined();
    expect((await w.watch.after("agent_browser_click", { selector: "@e8" }, miss, FORM))?.shot).toBe(SHOT);
    expect(w.looks).toEqual([["visual task", "low"], ["element errors", "high"]]);
    expect(w.stuck).toEqual([]);
    await w.watch.after("agent_browser_click", { selector: "@e7" }, miss, FORM);
    await w.watch.after("agent_browser_click", { selector: "@e6" }, miss, FORM);
    expect(w.stuck).toEqual(["ref_error"]);
  });

  it("checks a final submit on screen first and stops it, once per page state", async () => {
    const w = watch();
    await w.watch.after("agent_browser_snapshot", {}, result(FORM), FORM);
    const refusal = await w.watch.beforeClick("@e2", FORM);
    expect(refusal?.text).toContain('Not clicked. Check the screenshot before "Place order"');
    expect(refusal?.shot).toBe(SHOT);
    expect(await w.watch.beforeClick("@e2", FORM)).toBeUndefined();
    expect(w.looks).toEqual([["final submit", "low"]]);
  });

  it("with a helper model, stops a final submit only when its check does not say OK", async () => {
    const bad = watch(false, ["The email field shows an error"]);
    expect((await bad.watch.beforeClick("@e2", FORM))?.text).toContain('Not clicked. Visual check before "Place order": The email field shows an error');
    const ok = watch(false, ["OK, everything is filled."]);
    expect(await ok.watch.beforeClick("@e2", FORM)).toBeUndefined();
  });

  it("lets a final submit through when no look is available, and for other buttons", async () => {
    const down = watch(false, [undefined]);
    expect(await down.watch.beforeClick("@e2", FORM)).toBeUndefined();
    const other = watch();
    expect(await other.watch.beforeClick("@e1", FORM)).toBeUndefined();
    expect(other.looks).toEqual([]);
  });
});
