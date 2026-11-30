import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isBarren, isFinalSubmit, nameOfRef, snapshotKey, StuckTracker, type StuckReason } from "./triggers.js";

export interface WatchDeps {
  /** Ask the vision helper (through the daemon); undefined when it declines, is out of budget or fails. */
  look(reason: string, question: string): Promise<string | undefined>;
  /** Tell the daemon the agent is stuck again after help, so it can escalate. */
  stuck(reason: StuckReason): Promise<void>;
  /** The task's wording points at something visual. */
  taskIsVisual: boolean;
}

const ACTIONS = new Set(["agent_browser_click", "agent_browser_fill", "agent_browser_type", "agent_browser_select", "agent_browser_press", "agent_browser_scroll", "agent_browser_check", "agent_browser_uncheck"]);

const resultText = (result: CallToolResult): string => (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");

/**
 * Applies the vision rules to what the browser proxy sees: a visual task or an empty accessibility
 * tree gets one look per page state, a stuck agent gets one look and then an escalation, and a
 * final submit is checked on screen first. Each answer is appended to a tool result, never
 * inserted earlier, so the agent's transcript stays append-only.
 */
export class PageWatch {
  private readonly seen = new Set<string>();
  private readonly checked = new Set<string>();
  private readonly tracker = new StuckTracker();
  private strikes = 0;
  private page = "";

  constructor(private readonly deps: WatchDeps) {}

  /** The text to append to a result, if a rule fired. snapshot is the latest interactive snapshot the agent could see. */
  async after(name: string, args: Record<string, unknown>, result: CallToolResult, snapshot: string | undefined): Promise<string | undefined> {
    if (name === "agent_browser_snapshot" && !result.isError && !args["delta"] && !args["selector"] && args["interactive"] !== false && snapshot !== undefined) {
      this.page = snapshotKey(snapshot);
      if (this.seen.has(this.page)) return undefined;
      this.seen.add(this.page);
      if (isBarren(snapshot)) return this.hint("empty tree", "The accessibility tree shows no labelled controls. Which numbered elements should the agent use?");
      if (this.deps.taskIsVisual) return this.hint("visual task", "Describe the parts of this page that matter for the task and name the @refs to use.");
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
    return this.hint(reason === "repeat" ? "repeated action" : "element errors", "The agent is stuck: its last actions did not change the page or failed to find their element. What is on screen, and which @ref should it use next?");
  }

  /** A refusal when the page does not look ready for a final submit, else undefined. */
  async beforeClick(ref: string, snapshot: string | undefined): Promise<string | undefined> {
    const name = nameOfRef(snapshot, ref);
    if (!isFinalSubmit(name)) return undefined;
    const key = this.page + ref;
    if (this.checked.has(key)) return undefined;
    this.checked.add(key);
    const answer = await this.deps.look("final submit", `The agent is about to click "${name}". Does the form look correctly filled, with no visible error message? Start with OK if so; otherwise list what is wrong.`).catch(() => undefined);
    if (!answer || /^\W*ok\b/i.test(answer)) return undefined;
    return `Not clicked. Visual check before "${name}": ${answer}\nFix that, or click again to submit anyway.`;
  }

  private async hint(reason: string, question: string): Promise<string | undefined> {
    const answer = await this.deps.look(reason, question).catch(() => undefined);
    return answer ? `[vision: ${answer}]` : undefined;
  }
}
