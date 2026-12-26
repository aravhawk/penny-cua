import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { describeChange, runBatch, runFillForm, type SnapshotMemory, type UpstreamCall } from "./batch.js";

const FORM = [
  '- textbox "Name" [ref=e3]',
  '- textbox "Email" [ref=e4]',
  '- combobox "Plan" [expanded=false, ref=e5]: Free',
  '  - option "Free" [selected, ref=e6]',
  '- checkbox "Accept terms" [checked=false, ref=e1]',
  '- button "Next" [ref=e2]',
].join("\n");

const ok = (t = "ok"): CallToolResult => ({ content: [{ type: "text", text: t }] });
const fail = (t: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: t }] });

function fake(over: Record<string, (args: Record<string, unknown>) => CallToolResult> = {}, pages: string[] = [FORM]): { call: UpstreamCall; log: string[] } {
  const log: string[] = [];
  let shot = 0;
  const call: UpstreamCall = async (name, args) => {
    const key = [name.replace("agent_browser_", ""), args["selector"] ?? args["key"] ?? args["url"] ?? args["text"] ?? ""].join(" ");
    if (name === "agent_browser_snapshot") return ok(pages[Math.min(shot++, pages.length - 1)]);
    if (name === "agent_browser_wait_for_load") return ok();
    if (name === "agent_browser_get_url") return ok("http://site/");
    log.push(key + (name === "agent_browser_fill" ? "=" + String(args["text"]) : ""));
    return over[name]?.(args) ?? ok();
  };
  return { call, log };
}

describe("runBatch", () => {
  it("keeps the last good snapshot if refreshing after an action returns a tool error", async () => {
    const memory = { last: FORM, url: "http://site/" };
    const call: UpstreamCall = async (name) => name === "agent_browser_snapshot" ? fail("page unavailable") : ok("ok");
    const { ran, result } = await runBatch({ actions: [{ do: "press", value: "Enter" }] }, call, memory);
    expect(ran).toBe(1);
    expect(result.content).toEqual([{ type: "text", text: "Ran 1 actions.\n(no snapshot: page unavailable)" }]);
    expect(memory).toEqual({ last: FORM, url: "http://site/" });
  });

  it("stops before filling or submitting by ref when the initial snapshot reports an error", async () => {
    const calls: string[] = [];
    const call: UpstreamCall = async (name) => {
      calls.push(name);
      return name === "agent_browser_snapshot" ? fail("page unavailable") : ok("ok");
    };
    const { ran, result } = await runFillForm({ fields: { "@e3": "Ann" }, submit: "@e2" }, call, {});
    expect(calls).toEqual(["agent_browser_snapshot"]);
    expect(ran).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("page unavailable") }]);
  });

  it("runs every action in order and answers with a single snapshot", async () => {
    const { call, log } = fake();
    const memory: SnapshotMemory = {};
    const { result, ran } = await runBatch({ actions: [{ do: "fill", ref: "@e3", value: "Ann" }, { do: "select", ref: "@e5", value: "Pro" }, { do: "click", ref: "@e2" }, { do: "press", value: "Enter" }] }, call, memory);
    expect(ran).toBe(4);
    expect(result.isError).toBeUndefined();
    expect(log).toEqual(["fill @e3=Ann", "select @e5", "click @e2", "press Enter"]);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Ran 4 actions.");
    expect(text.match(/\[ref=e3\]/g)).toHaveLength(1);
    expect(memory.last).toContain("Accept terms");
  });

  it("stops at the first failure and says which step failed", async () => {
    const { call, log } = fake({ agent_browser_click: () => fail("not_found: @e9") });
    const { result, ran } = await runBatch({ actions: [{ do: "fill", ref: "@e3", value: "a" }, { do: "click", ref: "@e9" }, { do: "fill", ref: "@e4", value: "b" }] }, call, {});
    expect(ran).toBe(1);
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Failed at step 2 of 3 (click @e9): not_found: @e9");
    expect(text).toContain("Steps 1-1 ran.");
    expect(log).toEqual(["fill @e3=a", "click @e9"]);
  });

  it("turns an upstream exception into a failed step", async () => {
    const call: UpstreamCall = async (name) => {
      if (name === "agent_browser_open") throw new Error("browser closed");
      return ok(FORM);
    };
    const { result } = await runBatch({ actions: [{ do: "open", value: "http://x" }] }, call, {});
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("browser closed");
  });

  it("rejects a bad batch before running anything", async () => {
    const { call, log } = fake();
    for (const actions of [[], [{ do: "hover" }], [{ do: "fill", ref: "@e3" }], [{ do: "click" }], Array.from({ length: 16 }, () => ({ do: "press", value: "a" }))]) {
      const { result, ran } = await runBatch({ actions }, call, {});
      expect(result.isError).toBe(true);
      expect(ran).toBe(0);
    }
    expect(log).toEqual([]);
  });

  it("returns only the lines that changed since the snapshot the agent last saw", async () => {
    const after = FORM.replace('[checked=false, ref=e1]', '[checked=true, ref=e1]');
    const { call } = fake({}, [after]);
    const { result } = await runBatch({ actions: [{ do: "click", ref: "@e1" }] }, call, { last: FORM, url: "http://site/" });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Changed since your last snapshot (1 of 6 lines");
    expect(text).toContain("checked=true");
    expect(text).not.toContain("Email");
  });
});

describe("describeChange", () => {
  it("gives the whole snapshot with no baseline or when most of the page changed, and says when nothing changed", () => {
    expect(describeChange(undefined, FORM)).toBe(FORM);
    expect(describeChange(FORM, FORM)).toContain("No visible change");
    const withoutButton = FORM.replace('\n- button "Next" [ref=e2]', "");
    expect(describeChange(FORM, withoutButton)).toContain('Removed since your last snapshot (1 lines; every other ref is unchanged):\n- button "Next" [ref=e2]');
    const other = '- heading "Done" [ref=e1]\n- button "Back" [ref=e2]';
    expect(describeChange(FORM, other)).toBe(other);
  });
});

describe("runFillForm", () => {
  it("fills by label and by ref with the right action for each kind of field, then submits", async () => {
    const { call, log } = fake();
    const { result, ran } = await runFillForm({ fields: { Name: "Ann", email: "a@b.co", Plan: "Pro", "@e1": true }, submit: "@e2" }, call, {});
    expect(result.isError).toBeUndefined();
    expect(ran).toBe(5);
    expect(log).toEqual(["fill @e3=Ann", "fill @e4=a@b.co", "select @e5", "check @e1", "click @e2"]);
    expect((result.content[0] as { text: string }).text).toContain("Filled 4 fields and clicked @e2.");
  });

  it("unchecks, and falls back to typing into a combobox that is not a select", async () => {
    const { call, log } = fake({ agent_browser_select: () => fail("not_editable: not a <select>") });
    await runFillForm({ fields: { "Accept terms": false, Plan: "Pro" } }, call, {});
    expect(log).toEqual(["uncheck @e1", "select @e5", "fill @e5=Pro"]);
  });

  it("refuses unknown or ambiguous labels before filling anything", async () => {
    const { call, log } = fake();
    const missing = await runFillForm({ fields: { Name: "Ann", Phone: "1" } }, call, {});
    expect((missing.result.content[0] as { text: string }).text).toContain('no field labelled "Phone"');
    const both = await runFillForm({ fields: { "e": "x" } }, call, {});
    expect((both.result.content[0] as { text: string }).text).toContain("matches");
    expect(missing.ran + both.ran).toBe(0);
    expect(log).toEqual([]);
  });

  it("stops at the first field that fails and reports it", async () => {
    const { call } = fake({ agent_browser_fill: (a) => (a["selector"] === "@e4" ? fail("not_editable") : ok()) });
    const { result, ran } = await runFillForm({ fields: { Name: "Ann", Email: "x" } }, call, {});
    expect(ran).toBe(1);
    expect((result.content[0] as { text: string }).text).toContain("Failed at field 2 of 2 (Email): not_editable");
  });
});
