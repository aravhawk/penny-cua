import { createHash } from "node:crypto";

/** Task wording that points at something the accessibility tree cannot show. */
const VISUAL_TASK = /\b(maps?|charts?|graphs?|plots?|canvas|seats?|seating|colou?rs?|colou?r pickers?|swatch(?:es)?|images?|photos?|pictures?|logos?|icons?|captchas?|diagrams?)\b/i;

export const taskNeedsVision = (prompt: string): boolean => VISUAL_TASK.test(prompt);

const CONTROL_ROLES = new Set(["button", "link", "textbox", "searchbox", "checkbox", "radio", "switch", "combobox", "listbox", "option", "menuitem", "tab", "slider", "spinbutton", "treeitem"]);
const ROW = /^\s*- (\w[\w-]*)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

/** Whether an interactive snapshot offers nothing the agent could pick by name: no labelled control and no labelled clickable element. */
export function isBarren(snapshot: string): boolean {
  for (const line of snapshot.split("\n")) {
    const match = ROW.exec(line);
    if (!match?.[1] || !match[2]) continue;
    if (CONTROL_ROLES.has(match[1]) || /clickable/.test(match[3] ?? "")) return false;
  }
  return true;
}

export const snapshotKey = (snapshot: string): string => createHash("sha1").update(snapshot).digest("hex").slice(0, 12);

/** Name of the element a ref points at in a snapshot, when it has one. */
export function nameOfRef(snapshot: string | undefined, ref: string): string | undefined {
  // The ref may be a CSS selector the agent passed instead of a snapshot ref: match it literally, never as a pattern.
  const id = ref.replace(/^@/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const line of (snapshot ?? "").split("\n")) {
    if (!new RegExp("ref=" + id + "\\b").test(line)) continue;
    return ROW.exec(line)?.[2];
  }
  return undefined;
}

const FINAL_SUBMIT = /^(submit|place( your)? order|pay\b|pay now|confirm|send|checkout|complete|book|buy|purchase|register|sign up|create account|finish|apply|donate)/i;

export const isFinalSubmit = (name: string | undefined): boolean => name !== undefined && FINAL_SUBMIT.test(name.trim());

const REF_ERROR = /(not.?found|no such element|stale|unknown ref|invalid ref|cannot find|could not find|no element|not_found|detached|not visible)/i;

export type StuckReason = "repeat" | "ref_error";

/**
 * Notices an agent that is going nowhere: the same action three times with the page unchanged, or
 * two element errors in a row. Fires again on every further stuck call; a success on a changed page clears it.
 */
export class StuckTracker {
  private lastAction = "";
  private lastPage = "";
  private repeats = 0;
  private refErrors = 0;

  record(action: string, page: string, result: { isError: boolean; text: string }): StuckReason | undefined {
    const same = action === this.lastAction && page === this.lastPage;
    this.repeats = same ? this.repeats + 1 : 1;
    this.lastAction = action;
    this.lastPage = page;
    if (result.isError && REF_ERROR.test(result.text)) this.refErrors += 1;
    else if (!result.isError) this.refErrors = 0;
    if (this.refErrors >= 2) return "ref_error";
    return this.repeats >= 3 ? "repeat" : undefined;
  }
}
