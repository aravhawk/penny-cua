import type { Config } from "../../config/schema.js";
import { resolveSecretRef } from "../../config/load.js";
import type { Vault } from "../../types.js";
import { createGmailMailbox } from "./gmail.js";
import { createImapMailbox, type ImapClientFactory } from "./imap.js";
import type { Mailbox } from "./types.js";

export type { MailMessage, Mailbox } from "./types.js";
export { bodyText, extractCodes, extractLinks } from "./extract.js";

async function need(ref: Parameters<typeof resolveSecretRef>[0], vault: Vault | undefined, what: string): Promise<string> {
  const value = await resolveSecretRef(ref, vault);
  if (!value) throw new Error(`email.${what} is not set (check the environment variable or vault reference)`);
  return value;
}

/**
 * Builds the mailbox configured in `config.email` (IMAP first, then Gmail), or undefined when none is
 * configured. Credentials are resolved lazily at the first poll, so a missing env var surfaces as a
 * tool error instead of a startup crash.
 */
export function createMailbox(email: Config["email"], deps: { vault?: Vault; fetch?: typeof fetch; imapFactory?: ImapClientFactory; now?: () => number } = {}): Mailbox | undefined {
  const { imap, gmail } = email;
  if (imap) {
    return createImapMailbox(
      async () => ({ host: imap.host, port: imap.port, secure: imap.secure, user: imap.user, mailbox: imap.mailbox, password: await need(imap.password, deps.vault, "imap.password") }),
      deps.imapFactory,
    );
  }
  if (gmail) {
    return createGmailMailbox(
      async () => ({
        user: gmail.user,
        clientId: await need(gmail.clientId, deps.vault, "gmail.clientId"),
        clientSecret: await need(gmail.clientSecret, deps.vault, "gmail.clientSecret"),
        refreshToken: await need(gmail.refreshToken, deps.vault, "gmail.refreshToken"),
      }),
      deps.fetch,
      deps.now,
    );
  }
  return undefined;
}
