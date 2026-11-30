import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Detail, Shot } from "./capture.js";
import { isBarren, isFinalSubmit, nameOfRef, snapshotKey, StuckTracker, type StuckReason } from "./triggers.js";

/** What a look came back with: a helper model's answer when vision.model is set, else a screenshot for the agent's own model. */
export interface Look {
  answer?: string;
  shot?: Shot;
}

export interface Hint {
  text: string;
  shot?: Shot;
}

export interface WatchDeps {
  /** Take a look at the page (through the daemon, which counts it); undefined when it declines, is out of budget or fails. */
  look(reason: string, question: string, detail: Detail): Promise<Look | undefined>;
  /** Tell the daemon the agent is stuck again after help, so it can escalate. */
  stuck(reason: StuckReason): Promise<void>;
  /** The task's wording points at something visual. */
  taskIsVisual: boolean;
}

const ACTIONS = new Set(["agent_browser_click", "agent_browser_fill", "agent_browser_type", "agent_browser_select", "agent_browser_press", "agent_browser_scroll", "agent_browser_check", "agent_browser_uncheck"]);

const resultText = (result: CallToolResult): string => (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");

/**
 * Applies the vision rules to what the browser proxy sees: a visual task or an empty accessibility
 * tree gets one look per page state, a stuck agent gets a look and then an escalation, and a final
 * submit is checked on screen first. A look is an annotated screenshot appended to the tool result
 * (small the first time on a page state, full size the second time), never inserted earlier, so
 * the agent's transcript stays append-only.
 */
export class PageWatch {
  private readonly seen = new Set<string>();
  private readonly checked = new Set<string>();
  private readonly looks = new Map<string, number>();
  private readonly tracker = new StuckTracker();
  private strikes = 0;
  private page = "";

  constructor(private readonly deps: WatchDeps) {}

  /** What to append to a result, if a rule fired. snapshot is the latest interactive snapshot the agent could see. */
  async after(name: string, args: Record<string, unknown>, result: CallToolResult, snapshot: string | undefined): Promise<Hint | undefined> {
    if (name === "agent_browser_snapshot" && !result.isError && !args["delta"] && !args["selector"] && args["interactive"] !== false && snapshot !== undefined) {
      this.page = snapshotKey(snapshot);
      if (this.seen.has(this.page)) return undefined;
      this.seen.add(this.page);
      if (isBarren(snapshot)) return this.hint("empty tree", "The accessibility tree shows no labelled controls. Which numbered elements should the agent use?", "The accessibility tree shows no labelled controls; use the numbered elements in the screenshot.");
      if (this.deps.taskIsVisual) return this.hint("visual task", "Describe the parts of this page that matter for the task and name the @refs to use.", "This task is visual; the screenshot shows the page.");
      return undefined;
    }
    if (!ACTIONS.has(name)) return undefined;
    const reason = this.tracker.record(name + JSON.stringify(args), this.page, { isError: result.isError === true, text: resultText(result) });
    if (!reason) {
      this.strikes = 0;
      return undefined;
    }
    this.strikes += 1;
    if (this.strikes >= 2) {
      this.strikes = 0;
      await this.deps.stuck(reason).catch(() => undefined);
      return undefined;
    }
    return this.hint(
      reason === "repeat" ? "repeated action" : "element errors",
      "The agent is stuck: its last actions did not change the page or failed to find their element. What is on screen, and which @ref should it use next?",
      "You look stuck: your last actions did not change the page or failed to find their element. Check the screenshot and pick a different @ref.",
    );
  }

  /** A refusal when the page does not look ready for a final submit, else undefined. */
  async beforeClick(ref: string, snapshot: string | undefined): Promise<Hint | undefined> {
    const name = nameOfRef(snapshot, ref);
    if (!isFinalSubmit(name)) return undefined;
    const key = this.page + ref;
    if (this.checked.has(key)) return undefined;
    this.checked.add(key);
    const got = await this.look("final submit", `The agent is about to click "${name}". Does the form look correctly filled, with no visible error message? Start with OK if so; otherwise list what is wrong.`).catch(() => undefined);
    if (!got) return undefined;
    if (got.answer) return /^\W*ok\b/i.test(got.answer) ? undefined : { text: `Not clicked. Visual check before "${name}": ${got.answer}\nFix that, or click again to submit anyway.` };
    return { text: `Not clicked. Check the screenshot before "${name}": is the form filled correctly, with no visible error message? Fix what is wrong, or click "${name}" again to submit anyway.`, ...(got.shot ? { shot: got.shot } : {}) };
  }

  private look(reason: string, question: string): Promise<Look | undefined> {
    const count = this.looks.get(this.page) ?? 0;
    this.looks.set(this.page, count + 1);
    return this.deps.look(reason, question, count === 0 ? "low" : "high");
  }

  private async hint(reason: string, question: string, instruction: string): Promise<Hint | undefined> {
    const got = await this.look(reason, question).catch(() => undefined);
    if (!got) return undefined;
    if (got.answer) return { text: `[vision: ${got.answer}]` };
    return { text: `[vision: ${instruction} Label N in the screenshot is @eN.]`, ...(got.shot ? { shot: got.shot } : {}) };
  }
}
