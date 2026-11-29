import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { MailMessage, MailQuery, Mailbox } from "./types.js";

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  mailbox: string;
}

/** The slice of ImapFlow this module uses (lets tests substitute a fake server). */
export interface ImapClientLike {
  connect(): Promise<void>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  search(query: Record<string, unknown>, options: { uid: true }): Promise<number[] | false | undefined>;
  fetch(range: number[], query: { source: true; internalDate: true }, options: { uid: true }): AsyncIterable<{ uid: number; source?: Buffer; internalDate?: Date | string | false }>;
  logout(): Promise<void>;
}

export type ImapClientFactory = (settings: ImapSettings) => ImapClientLike;

const MAX_MESSAGES = 10;

const defaultFactory: ImapClientFactory = (s) =>
  new ImapFlow({ host: s.host, port: s.port, secure: s.secure, auth: { user: s.user, pass: s.password }, logger: false }) as unknown as ImapClientLike;

/**
 * IMAP mailbox. Opens a short-lived connection per poll (no idle sockets to keep alive) and reads at
 * most the 10 newest matching messages. IMAP SINCE only has day resolution, so the exact cut-off is
 * applied to each message's date afterwards.
 */
export function createImapMailbox(resolveSettings: () => Promise<ImapSettings>, factory: ImapClientFactory = defaultFactory): Mailbox {
  return {
    kind: "imap",
    async fetchRecent(query: MailQuery): Promise<MailMessage[]> {
      const settings = await resolveSettings();
      const client = factory(settings);
      await client.connect();
      try {
        const lock = await client.getMailboxLock(settings.mailbox);
        try {
          const criteria: Record<string, unknown> = { since: query.since };
          if (query.from) criteria["from"] = query.from;
          if (query.subjectContains) criteria["subject"] = query.subjectContains;
          const uids = (await client.search(criteria, { uid: true })) || [];
          const out: MailMessage[] = [];
          for await (const msg of client.fetch(uids.slice(-MAX_MESSAGES), { source: true, internalDate: true }, { uid: true })) {
            if (!msg.source) continue;
            const parsed = await simpleParser(msg.source);
            const date = parsed.date ?? (msg.internalDate ? new Date(msg.internalDate) : new Date(0));
            if (date < query.since) continue;
            out.push({
              id: String(msg.uid),
              from: parsed.from?.text ?? "",
              subject: parsed.subject ?? "",
              date,
              text: parsed.text ?? "",
              ...(typeof parsed.html === "string" ? { html: parsed.html } : {}),
            });
          }
          return out.sort((a, b) => b.date.getTime() - a.date.getTime());
        } finally {
          lock.release();
        }
      } finally {
        await client.logout().catch(() => undefined);
      }
    },
  };
}
