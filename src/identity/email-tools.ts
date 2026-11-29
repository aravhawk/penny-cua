import { z } from "zod";
import type { RunnerContext, ToolDefinition } from "../types.js";
import { resolveDeps, type IdentityDeps } from "./deps.js";
import { bodyText, createMailbox, extractCodes, extractLinks, type MailMessage, type Mailbox } from "./email/index.js";
import { ToolFailure, defineTool, textResult } from "./tool.js";

const POLL_MS = 3000;
const NO_MAILBOX =
  "No email connector is configured. Ask a person instead: ask_human with kind=code and a prompt naming the site and the address the mail was sent to.";

const filters = {
  from: z.string().optional().describe("Part of the sender address or name, e.g. github.com."),
  subject_contains: z.string().optional(),
  since_sec: z.number().int().min(10).max(3600).optional().describe("Only mail from the last N seconds (default 300)."),
  timeout_sec: z.number().int().min(0).max(180).optional().describe("How long to keep polling for new mail (default 45)."),
};

/**
 * Verification-mail tools. Codes and magic links are low-value and short-lived, so they are returned
 * to the agent in plain text (unlike vault secrets); the mailbox password never leaves the daemon.
 */
export function createEmailTools(ctx: RunnerContext, rawDeps: IdentityDeps = {}): ToolDefinition[] {
  const deps = resolveDeps(rawDeps);
  let mailbox: Mailbox | undefined | null = "mailbox" in rawDeps ? rawDeps.mailbox : null;

  const getMailbox = (): Mailbox | undefined => {
    if (mailbox === null) mailbox = createMailbox(ctx.config.email, { vault: ctx.vault, fetch: deps.fetch, now: deps.now });
    return mailbox;
  };

  async function waitFor<T>(
    args: { from?: string | undefined; subject_contains?: string | undefined; since_sec?: number | undefined; timeout_sec?: number | undefined },
    pick: (msg: MailMessage) => T | undefined,
  ): Promise<{ msg: MailMessage; value: T } | undefined> {
    const box = getMailbox();
    if (!box) throw new ToolFailure(NO_MAILBOX);
    const since = new Date(deps.now() - (args.since_sec ?? 300) * 1000);
    const deadline = deps.now() + (args.timeout_sec ?? 45) * 1000;
    const from = args.from?.toLowerCase();
    const subject = args.subject_contains?.toLowerCase();
    for (;;) {
      const messages = await box.fetchRecent({ since, ...(args.from ? { from: args.from } : {}), ...(args.subject_contains ? { subjectContains: args.subject_contains } : {}) });
      for (const msg of messages.sort((a, b) => b.date.getTime() - a.date.getTime())) {
        if (msg.date < since) continue;
        if (from && !msg.from.toLowerCase().includes(from)) continue;
        if (subject && !msg.subject.toLowerCase().includes(subject)) continue;
        const value = pick(msg);
        if (value !== undefined) return { msg, value };
      }
      if (deps.now() >= deadline) return undefined;
      await deps.sleep(POLL_MS);
    }
  }

  const describeMail = (msg: MailMessage): string => `from ${msg.from.slice(0, 80)}, subject "${msg.subject.slice(0, 80)}", ${Math.max(0, Math.round((deps.now() - msg.date.getTime()) / 1000))}s ago`;

  const getEmailCode = defineTool(ctx, {
    name: "get_email_code",
    description:
      "Read the newest email verification code (4-10 digits) from the configured inbox, waiting for it to arrive. If no email connector is set up this fails: then use ask_human kind=code.",
    input: filters,
    async run(args) {
      const hit = await waitFor(args, (msg) => extractCodes(`${msg.subject}\n${bodyText(msg)}`)[0]);
      if (!hit) {
        return textResult("No matching email with a code arrived in time. Check the sender/subject filters, request a new code, or use ask_human kind=code.", { found: false });
      }
      return textResult(`code: ${hit.value} (${describeMail(hit.msg)})`, { found: true, code: hit.value });
    },
  });

  const getEmailLink = defineTool(ctx, {
    name: "get_email_link",
    description:
      "Read the newest verification or magic-link URL from the configured inbox, waiting for it to arrive. Open it with the browser. If no email connector is set up this fails: then use ask_human.",
    input: { ...filters, link_contains: z.string().optional().describe("Only links containing this text, e.g. the site's domain.") },
    async run(args) {
      const hit = await waitFor(args, (msg) => {
        const links = extractLinks({ ...(msg.html ? { html: msg.html } : {}), text: msg.text, ...(args.link_contains ? { contains: args.link_contains } : {}) });
        return links.length > 0 ? links : undefined;
      });
      if (!hit) return textResult("No matching email with a link arrived in time. Check the filters or request a new email.", { found: false });
      const [best, ...rest] = hit.value;
      return textResult(
        [`link: ${best?.url}`, `(${describeMail(hit.msg)})`, ...(rest.length ? [`other links: ${rest.slice(0, 2).map((l) => l.url).join(" ")}`] : [])].join("\n"),
        { found: true, url: best?.url },
      );
    },
  });

  return [getEmailCode, getEmailLink];
}
