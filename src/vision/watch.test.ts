import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { PageWatch } from "./watch.js";

const result = (text: string, isError = false): CallToolResult => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
const BARREN = '- generic [ref=e1] clickable [onclick]\n- generic [ref=e2] clickable [onclick]';
const FORM = '- textbox "Email" [ref=e1]\n- button "Place order" [ref=e2]';

function watch(taskIsVisual = false, answers: Array<string | undefined> = ["@e2 is the red swatch"]): { watch: PageWatch; looks: string[]; stuck: string[] } {
  const looks: string[] = [];
  const stuck: string[] = [];
  const queue = [...answers];
  return {
    looks,
    stuck,
    watch: new PageWatch({
      taskIsVisual,
      look: async (reason) => (looks.push(reason), queue.length > 1 ? queue.shift() : queue[0]),
      stuck: async (reason) => void stuck.push(reason),
    }),
  };
}

describe("PageWatch", () => {
  it("asks for a look once per page state when the accessibility tree has nothing to pick", async () => {
    const w = watch();
    expect(await w.watch.after("agent_browser_snapshot", {}, result(BARREN), BARREN)).toBe("[vision: @e2 is the red swatch]");
    expect(await w.watch.after("agent_browser_snapshot", {}, result(BARREN), BARREN)).toBeUndefined();
    expect(w.looks).toEqual(["empty tree"]);
  });

  it("looks at a visual task even when the tree has labels, and not at an ordinary one", async () => {
    const visual = watch(true);
    expect(await visual.watch.after("agent_browser_snapshot", {}, result(FORM), FORM)).toContain("[vision:");
    expect(visual.looks).toEqual(["visual task"]);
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

  it("gives one look when the agent gets stuck, then escalates if it stays stuck", async () => {
    const w = watch();
    await w.watch.after("agent_browser_snapshot", {}, result(FORM), FORM);
    const miss = result("not_found: no element @e9", true);
    expect(await w.watch.after("agent_browser_click", { selector: "@e9" }, miss, FORM)).toBeUndefined();
    expect(await w.watch.after("agent_browser_click", { selector: "@e8" }, miss, FORM)).toContain("[vision:");
    expect(w.looks).toEqual(["element errors"]);
    expect(w.stuck).toEqual([]);
    await w.watch.after("agent_browser_click", { selector: "@e7" }, miss, FORM);
    await w.watch.after("agent_browser_click", { selector: "@e6" }, miss, FORM);
    expect(w.stuck).toEqual(["ref_error"]);
  });

  it("checks a final submit on screen first and stops it when the page is not ready, once per page state", async () => {
    const w = watch(false, ["The email field shows an error", "OK"]);
    await w.watch.after("agent_browser_snapshot", {}, result(FORM), FORM);
    expect(await w.watch.beforeClick("@e2", FORM)).toContain("Not clicked. Visual check before \"Place order\": The email field shows an error");
    expect(await w.watch.beforeClick("@e2", FORM)).toBeUndefined();
    expect(w.looks).toEqual(["final submit"]);
  });

  it("lets a final submit through when the check says OK, when the helper is unavailable, and for other buttons", async () => {
    const ok = watch(false, ["OK, everything is filled."]);
    expect(await ok.watch.beforeClick("@e2", FORM)).toBeUndefined();
    const down = watch(false, [undefined]);
    expect(await down.watch.beforeClick("@e2", FORM)).toBeUndefined();
    const other = watch();
    expect(await other.watch.beforeClick("@e1", FORM)).toBeUndefined();
    expect(other.looks).toEqual([]);
  });
});
