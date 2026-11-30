import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { allowedArguments, compactSnapshot, leanTools } from "./lean.js";
import { truncateResult } from "./proxy.js";

const upstream: Tool[] = [
  {
    name: "agent_browser_open",
    description: "A very long upstream description that must not be forwarded.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "URL to open." }, headed: { type: "boolean" }, extraArgs: { type: "array", items: { type: "string" } } } },
  },
  { name: "agent_browser_click", description: "x", inputSchema: { type: "object", properties: { selector: { type: "string", description: "long" }, human: { type: "boolean" }, modifiers: { type: "array" } }, required: ["selector"] } },
  { name: "agent_browser_flow_run", description: "x", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
];

describe("leanTools", () => {
  it("keeps only listed tools, terse descriptions and the parameters the agent may use", () => {
    const { tools } = leanTools(upstream);
    expect(tools.map((t) => t.name)).toEqual(["agent_browser_open", "agent_browser_click", "agent_browser_batch", "agent_browser_fill_form"]);
    expect(tools[0]?.description).not.toContain("upstream");
    expect(Object.keys(tools[0]?.inputSchema.properties ?? {})).toEqual(["url"]);
    expect(tools[1]?.inputSchema.required).toEqual(["selector"]);
    expect(JSON.stringify(tools[1])).not.toContain("human");
  });

  it("refuses arguments that could change how the browser is launched", () => {
    expect(allowedArguments("agent_browser_open")).toEqual(["url"]);
    expect(allowedArguments("agent_browser_open")).not.toContain("headed");
    expect(allowedArguments("agent_browser_flow_run")).toBeUndefined();
  });
});

describe("compactSnapshot", () => {
  const long = "x".repeat(300);
  const snapshot = ['- cell [ref=e11]', '  - link "keep me" [ref=e12]', '- row [ref=e13]', `  - link "${long}" [ref=e14] hint="${long}"`, '- cell "named cell" [ref=e15]'].join("\n");

  it("drops a container whose text is only its children's names, but keeps one with extra text", () => {
    const text = [
      '- cell "Title text (site.com)" [ref=e1]',
      '  - link "Title text" [ref=e2]',
      '  - link "site.com" [ref=e3]',
      '- cell "100 points by bob 5 hours ago | 30 comments" [ref=e4]',
      '  - link "bob" [ref=e5]',
      '  - link "30 comments" [ref=e6]',
    ].join("\n");
    const out = compactSnapshot(text);
    expect(out).not.toContain("[ref=e1]");
    expect(out).toContain('"Title text" [ref=e2]');
    expect(out).toContain("100 points by bob");
  });

  it("drops nameless layout containers and shortens long names and hints", () => {
    const out = compactSnapshot(snapshot);
    expect(out).not.toContain("[ref=e11]");
    expect(out).not.toContain("[ref=e13]");
    expect(out).toContain('"keep me" [ref=e12]');
    expect(out).toContain('"named cell" [ref=e15]');
    expect(out.length).toBeLessThan(snapshot.length / 2);
    expect(out).toMatch(/\[ref=e14\] hint="x{40}"/);
  });
});

describe("truncateResult", () => {
  it("cuts long text and says how to ask for less", () => {
    const out = truncateResult({ content: [{ type: "text", text: "a".repeat(50) }] }, 20);
    expect(out.content[0]).toMatchObject({ type: "text" });
    const text = (out.content[0] as { text: string }).text;
    expect(text.startsWith("a".repeat(20))).toBe(true);
    expect(text).toContain("30 more characters omitted");
  });
  it("leaves short results and a zero cap alone", () => {
    const result = { content: [{ type: "text" as const, text: "short" }] };
    expect(truncateResult(result, 20)).toEqual(result);
    expect(truncateResult({ content: [{ type: "text", text: "a".repeat(50) }] }, 0).content[0]).toMatchObject({ text: "a".repeat(50) });
  });
});
