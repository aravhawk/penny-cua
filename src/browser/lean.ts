import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { BATCH_TOOLS } from "./batch.js";

interface LeanTool {
  description: string;
  params: readonly string[];
  /** Short parameter notes, only where the name alone is not enough. */
  notes?: Record<string, string>;
}

const REF = "@ref from a snapshot, or a CSS selector";

/**
 * The subset of agent-browser's tools that browser tasks use, with terse descriptions. The full
 * set costs about 7k tokens on every model call; this costs about an eighth of that. Everything a
 * task could need beyond it (flows, network, screenshots) stays reachable with `browser.tools: "full"`.
 */
const LEAN: Record<string, LeanTool> = {
  agent_browser_open: { description: "Open a URL (starts the browser on first use).", params: ["url"] },
  agent_browser_snapshot: {
    description: "Accessibility snapshot with @refs to act on. Default: interactive elements only; interactive=false adds page text.",
    params: ["interactive", "compact", "selector", "delta", "depth"],
    notes: { selector: "scope to one region", delta: "only what changed since the last snapshot" },
  },
  agent_browser_click: { description: "Click an element.", params: ["selector", "button"], notes: { selector: REF } },
  agent_browser_fill: { description: "Replace an input's value.", params: ["selector", "text"], notes: { selector: REF } },
  agent_browser_type: { description: "Type into an element key by key, for inputs that need key events.", params: ["selector", "text", "clear"], notes: { selector: REF } },
  agent_browser_press: { description: "Press a key, e.g. Enter, Tab, Control+a.", params: ["key"] },
  agent_browser_select: { description: "Choose option(s) in a select element.", params: ["selector", "values", "by"], notes: { selector: REF } },
  agent_browser_scroll: { description: "Scroll the page or an element.", params: ["direction", "amount", "selector"] },
  agent_browser_read: { description: "Fetch a page as clean text without driving the browser; best for articles and docs. Omit url for the current tab.", params: ["url", "outline"] },
  agent_browser_get_text: { description: "Visible text of one element.", params: ["selector"], notes: { selector: REF } },
  agent_browser_eval: { description: "Run JavaScript in the page and return the result. The script is an expression (document.title) or statements ending in return; await works.", params: ["script"] },
  agent_browser_wait_for_text: { description: "Wait until text appears on the page.", params: ["text"] },
  agent_browser_wait_for_load: { description: "Wait for a load state.", params: ["state"] },
  agent_browser_back: { description: "Go back one page.", params: [] },
  agent_browser_tab_new: { description: "Open a URL in a new tab.", params: ["url"] },
  agent_browser_tab_switch: { description: "Switch to a tab by id, e.g. t1.", params: ["tab"] },
  agent_browser_tab_list: { description: "List open tabs.", params: [] },
};

const INSTRUCTIONS = "Snapshot after navigating, then act on the @refs. Refs go stale after navigation.";

/** Arguments the agent may pass to a tool; anything else (headed, extraArgs, restore, session, ...) is dropped. */
export function allowedArguments(tool: string): readonly string[] | undefined {
  return LEAN[tool]?.params;
}

function slimProperty(schema: unknown, note?: string): Record<string, unknown> {
  const source = (typeof schema === "object" && schema !== null ? schema : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["type", "enum", "items", "oneOf"]) if (source[key] !== undefined) out[key] = source[key];
  if (out["items"] && typeof out["items"] === "object") out["items"] = slimProperty(out["items"]);
  if (note) out["description"] = note;
  return out;
}

const NAMELESS_CONTAINER = /^\s*- (?:cell|row|generic|group|list|table|rowgroup|columnheader|LayoutTable\w*) \[ref=e\d+\]$/;
const LONG_NAME = /"([^"\\]|\\.){161,}"/g;
const LONG_HINT = /hint="((?:[^"\\]|\\.){41,})"/g;

const NAMED_CONTAINER = /^(\s*)- (?:cell|row|LayoutTable\w*) "((?:[^"\\]|\\.)*)" \[ref=e\d+\]$/;
const CHILD_NAME = /^\s*- \w+ "((?:[^"\\]|\\.)*)"/;
const indentOf = (line: string): number => line.length - line.trimStart().length;

/** True for a named container whose text is just its children's names, which the next lines already list. */
function repeatsChildren(lines: string[], index: number): boolean {
  const match = NAMED_CONTAINER.exec(lines[index] ?? "");
  if (!match) return false;
  const indent = (match[1] ?? "").length;
  const names: string[] = [];
  for (let i = index + 1; i < lines.length && indentOf(lines[i] ?? "") > indent; i++) {
    const child = CHILD_NAME.exec(lines[i] ?? "");
    if (child?.[1]) names.push(child[1]);
  }
  if (names.length === 0) return false;
  let rest = match[2] ?? "";
  for (const name of names) rest = rest.replace(name, "");
  return rest.replace(/[^\p{L}\p{N}]/gu, "").length <= 6;
}

/**
 * Shrink a snapshot without losing anything the agent acts on: unnamed layout containers carry only
 * a ref and nothing to identify them, and very long accessible names and hints repeat text that
 * the child nodes already show.
 */
export function compactSnapshot(text: string): string {
  const lines = text.split("\n").filter((line) => !NAMELESS_CONTAINER.test(line));
  return lines
    .filter((line, i) => !repeatsChildren(lines, i))
    .map((line) => line.replace(LONG_NAME, (m) => `${m.slice(0, 157)}..."`).replace(LONG_HINT, (_m, hint: string) => `hint="${hint.slice(0, 40)}"`))
    .join("\n");
}

export interface LeanSurface {
  tools: Tool[];
  instructions: string;
}

/** Reduce an agent-browser tool list to the lean surface. Tools missing upstream are skipped. */
export function leanTools(upstream: readonly Tool[]): LeanSurface {
  const tools: Tool[] = [];
  for (const [name, lean] of Object.entries(LEAN)) {
    const tool = upstream.find((t) => t.name === name);
    if (!tool) continue;
    const source = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
    const properties: Record<string, object> = {};
    for (const param of lean.params) if (source[param] !== undefined) properties[param] = slimProperty(source[param], lean.notes?.[param]);
    const required = (tool.inputSchema.required ?? []).filter((p) => p in properties);
    tools.push({ name, description: lean.description, inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) } });
  }
  return { tools: [...tools, ...BATCH_TOOLS], instructions: INSTRUCTIONS };
}
