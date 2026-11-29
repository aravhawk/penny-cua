import type { Tool } from "@modelcontextprotocol/sdk/types.js";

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
  agent_browser_eval: { description: "Run JavaScript in the page and return the result.", params: ["script"] },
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
  return { tools, instructions: INSTRUCTIONS };
}
