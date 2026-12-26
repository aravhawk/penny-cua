import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { compactSnapshot } from "./lean.js";

export const BATCH_TOOL = "agent_browser_batch";
export const FORM_TOOL = "agent_browser_fill_form";

const MAX_ACTIONS = 15;
const WAIT_MS = 15_000;
const SETTLE_MS = 5_000;

/** Calls one upstream agent-browser tool. */
export type UpstreamCall = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;

/** The last snapshot the agent saw, so a batch can answer with only what changed. */
export interface SnapshotMemory {
  last?: string;
  /** Page the last snapshot came from; refs of another page are never described as unchanged. */
  url?: string;
}

export interface BatchHooks {
  /** Called before each click; a returned text stops the batch there instead of clicking. */
  beforeClick?: (ref: string) => Promise<string | undefined>;
}

export async function pageUrl(call: UpstreamCall): Promise<string> {
  try {
    return resultText(await call("agent_browser_get_url", {}));
  } catch {
    return "";
  }
}

export interface BatchOutcome {
  result: CallToolResult;
  /** Upstream actions that ran, so usage can count them. */
  ran: number;
}

const ACTIONS = ["click", "fill", "select", "press", "scroll", "wait_for_text", "open"] as const;
type ActionName = (typeof ACTIONS)[number];

interface Action {
  do: ActionName;
  ref?: string;
  value?: string;
  amount?: number;
}

export const BATCH_TOOLS: Tool[] = [
  {
    name: BATCH_TOOL,
    description:
      "Run several actions in order in one call. Stops at the first failure and says which step failed; returns one snapshot of what changed. No secrets.",
    inputSchema: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              do: { type: "string", enum: [...ACTIONS] },
              ref: { type: "string", description: "@ref or CSS selector" },
              value: { type: "string", description: "text, option, key, URL, wait text or scroll direction" },
              amount: { type: "integer" },
            },
            required: ["do"],
          },
        },
      },
      required: ["actions"],
    },
  },
  {
    name: FORM_TOOL,
    description:
      "Fill a form in one call: fields maps an @ref or field label to a value (true/false for checkboxes); submit is an @ref to click after. No secrets.",
    inputSchema: {
      type: "object",
      properties: {
        fields: { type: "object", additionalProperties: {} },
        submit: { type: "string" },
      },
      required: ["fields"],
    },
  },
];

const text = (value: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });

function resultText(result: CallToolResult): string {
  return (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
}

async function attempt(call: UpstreamCall, name: string, args: Record<string, unknown>): Promise<string | undefined> {
  try {
    const result = await call(name, args);
    return result.isError ? resultText(result).slice(0, 300) || "failed" : undefined;
  } catch (err) {
    return (err instanceof Error ? err.message : String(err)).slice(0, 300);
  }
}

async function snapshot(call: UpstreamCall): Promise<string> {
  const result = await call("agent_browser_snapshot", { interactive: true, compact: true });
  if (result.isError) throw new Error(resultText(result).slice(0, 300) || "snapshot failed");
  return compactSnapshot(resultText(result));
}

/** The snapshot lines that differ from the one the agent last saw, or the whole snapshot when most of the page changed. */
export function describeChange(previous: string | undefined, next: string): string {
  if (previous === undefined) return next;
  const before = new Set(previous.split("\n"));
  const lines = next.split("\n");
  const now = new Set(lines);
  const changed = lines.filter((line) => !before.has(line));
  const removed = [...before].filter((line) => !now.has(line));
  if (changed.length === 0) return removed.length === 0 ? "No visible change since your last snapshot." : `Removed since your last snapshot (${removed.length} lines; every other ref is unchanged):\n${removed.slice(0, 8).join("\n")}`;
  if (changed.length * 2 > lines.length) return next;
  const gone = removed.length;
  return `Changed since your last snapshot (${changed.length} of ${lines.length} lines; every other ref is unchanged):\n${changed.join("\n")}${gone > 0 ? `\n(${gone} earlier lines are gone)` : ""}`;
}

async function finish(call: UpstreamCall, memory: SnapshotMemory, head: string, isError: boolean, ran: number): Promise<BatchOutcome> {
  let body: string;
  try {
    await attempt(call, "agent_browser_wait_for_load", { state: "domcontentloaded", waitTimeoutMs: SETTLE_MS, timeoutMs: SETTLE_MS + 3_000 });
    const next = await snapshot(call);
    const url = await pageUrl(call);
    body = describeChange(url === memory.url ? memory.last : undefined, next);
    memory.last = next;
    memory.url = url;
  } catch (err) {
    body = `(no snapshot: ${err instanceof Error ? err.message : String(err)})`;
  }
  return { result: text(`${head}\n${body}`, isError), ran };
}

function parseActions(raw: unknown): Action[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "actions must be a non-empty list";
  if (raw.length > MAX_ACTIONS) return `at most ${MAX_ACTIONS} actions per batch`;
  const actions: Action[] = [];
  for (const [i, item] of raw.entries()) {
    const step = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
    const name = ACTIONS.find((a) => a === step["do"]);
    const where = `action ${i + 1}`;
    if (!name) return `${where}: do must be one of ${ACTIONS.join(", ")}`;
    const ref = typeof step["ref"] === "string" ? step["ref"] : undefined;
    const value = typeof step["value"] === "string" ? step["value"] : undefined;
    if ((name === "click" || name === "fill" || name === "select") && !ref) return `${where}: ${name} needs ref`;
    if (name !== "click" && name !== "scroll" && value === undefined) return `${where}: ${name} needs value`;
    actions.push({ do: name, ...(ref ? { ref } : {}), ...(value === undefined ? {} : { value }), ...(typeof step["amount"] === "number" ? { amount: step["amount"] } : {}) });
  }
  return actions;
}

function toUpstream(action: Action): [string, Record<string, unknown>] {
  switch (action.do) {
    case "click":
      return ["agent_browser_click", { selector: action.ref }];
    case "fill":
      return ["agent_browser_fill", { selector: action.ref, text: action.value }];
    case "select":
      return ["agent_browser_select", { selector: action.ref, values: [action.value] }];
    case "press":
      return ["agent_browser_press", { key: action.value }];
    case "scroll":
      return ["agent_browser_scroll", { direction: action.value ?? "down", ...(action.amount === undefined ? {} : { amount: action.amount }), ...(action.ref ? { selector: action.ref } : {}) }];
    case "wait_for_text":
      return ["agent_browser_wait_for_text", { text: action.value, waitTimeoutMs: WAIT_MS, timeoutMs: WAIT_MS + 5_000 }];
    case "open":
      return ["agent_browser_open", { url: action.value }];
  }
}

const label = (action: Action): string => `${action.do}${action.ref ? ` ${action.ref}` : ""}`;

/** Run actions in order, stop at the first failure, and answer with one snapshot of what changed. */
export async function runBatch(args: Record<string, unknown>, call: UpstreamCall, memory: SnapshotMemory, hooks: BatchHooks = {}): Promise<BatchOutcome> {
  const actions = parseActions(args["actions"]);
  if (typeof actions === "string") return { result: text(`Nothing ran: ${actions}.`, true), ran: 0 };
  for (const [i, action] of actions.entries()) {
    const [name, upstream] = toUpstream(action);
    const refusal = action.do === "click" && action.ref ? await hooks.beforeClick?.(action.ref) : undefined;
    const problem = refusal ?? (await attempt(call, name, upstream));
    if (problem) return finish(call, memory, `Failed at step ${i + 1} of ${actions.length} (${label(action)}): ${problem}\nSteps 1-${i} ran.`, true, i);
  }
  return finish(call, memory, `Ran ${actions.length} actions.`, false, actions.length);
}

const FIELD_ROLES = new Set(["textbox", "searchbox", "spinbutton", "combobox", "listbox", "checkbox", "radio", "switch", "slider"]);
const TOGGLES = new Set(["checkbox", "radio", "switch"]);
const ROW = /^\s*- (\w[\w-]*)(?: "((?:[^"\\]|\\.)*)")?.*?\[(?:[^\]]*, )?ref=(e\d+)\]/;

interface Field {
  ref: string;
  role: string;
  name: string;
}

function parseFields(snapshotText: string): Field[] {
  const fields: Field[] = [];
  for (const line of snapshotText.split("\n")) {
    const match = ROW.exec(line);
    if (match?.[1] && match[3] && FIELD_ROLES.has(match[1])) fields.push({ ref: `@${match[3]}`, role: match[1], name: match[2] ?? "" });
  }
  return fields;
}

const isSelector = (key: string): boolean => /^[@#.[]/.test(key) || key.includes("[") || key.includes(">");

function resolve(key: string, fields: Field[]): { field: Field } | { problem: string } {
  if (isSelector(key)) return { field: fields.find((f) => f.ref === key) ?? { ref: key, role: "textbox", name: key } };
  const wanted = key.trim().toLowerCase();
  const exact = fields.filter((f) => f.name.toLowerCase() === wanted);
  const found = exact.length > 0 ? exact : fields.filter((f) => f.name.toLowerCase().includes(wanted));
  const [only] = found;
  if (found.length === 1 && only) return { field: only };
  return { problem: found.length === 0 ? `no field labelled "${key}"` : `"${key}" matches ${found.length} fields (${found.map((f) => `${f.ref} "${f.name}"`).join(", ")}); use an @ref` };
}

const truthy = (value: unknown): boolean => value === true || (typeof value === "string" && ["true", "yes", "on", "1", "checked"].includes(value.trim().toLowerCase()));

/** Fill several fields (by @ref or label) in one call, optionally click a submit ref, and answer with one snapshot of what changed. */
export async function runFillForm(args: Record<string, unknown>, call: UpstreamCall, memory: SnapshotMemory, hooks: BatchHooks = {}): Promise<BatchOutcome> {
  const raw = args["fields"];
  const entries = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.entries(raw) : [];
  if (entries.length === 0) return { result: text("Nothing ran: fields must map an @ref or a label to a value.", true), ran: 0 };
  if (entries.length > MAX_ACTIONS * 2) return { result: text(`Nothing ran: at most ${MAX_ACTIONS * 2} fields per call.`, true), ran: 0 };
  const submit = typeof args["submit"] === "string" && args["submit"] ? args["submit"] : undefined;

  let fields: Field[];
  try {
    fields = parseFields(await snapshot(call));
  } catch (err) {
    return { result: text(`Nothing ran: could not read the page (${err instanceof Error ? err.message : String(err)}).`, true), ran: 0 };
  }
  const plan: Array<{ field: Field; value: unknown }> = [];
  for (const [key, value] of entries) {
    const resolved = resolve(key, fields);
    if ("problem" in resolved) return { result: text(`Nothing ran: ${resolved.problem}.`, true), ran: 0 };
    plan.push({ field: resolved.field, value });
  }

  for (const [i, { field, value }] of plan.entries()) {
    const wanted = typeof value === "string" ? value : String(value);
    let problem: string | undefined;
    if (TOGGLES.has(field.role)) problem = await attempt(call, truthy(value) ? "agent_browser_check" : "agent_browser_uncheck", { selector: field.ref });
    else if (field.role === "combobox" || field.role === "listbox") {
      problem = await attempt(call, "agent_browser_select", { selector: field.ref, values: [wanted] });
      if (problem) problem = (await attempt(call, "agent_browser_fill", { selector: field.ref, text: wanted })) && problem;
    } else problem = await attempt(call, "agent_browser_fill", { selector: field.ref, text: wanted });
    if (problem) return finish(call, memory, `Failed at field ${i + 1} of ${plan.length} (${field.name || field.ref}): ${problem}\nFields 1-${i} were filled.`, true, i);
  }
  if (submit) {
    const problem = (await hooks.beforeClick?.(submit)) ?? (await attempt(call, "agent_browser_click", { selector: submit }));
    if (problem) return finish(call, memory, `Filled ${plan.length} fields, but clicking ${submit} failed: ${problem}`, true, plan.length);
  }
  return finish(call, memory, `Filled ${plan.length} fields${submit ? ` and clicked ${submit}` : ""}.`, false, plan.length + (submit ? 1 : 0));
}
