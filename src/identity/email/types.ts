export interface MailMessage {
  id: string;
  from: string;
  subject: string;
  date: Date;
  text: string;
  html?: string;
}

export interface MailQuery {
  /** Case-insensitive substring of the sender. */
  from?: string;
  /** Case-insensitive substring of the subject. */
  subjectContains?: string;
  /** Only messages received at or after this instant. */
  since: Date;
}

/** Read-only access to the mailbox that receives verification mail. Implementations hold no long-lived connection. */
export interface Mailbox {
  readonly kind: "imap" | "gmail";
  /** Newest-first messages matching the query (best effort filtering; callers re-check). */
  fetchRecent(query: MailQuery): Promise<MailMessage[]>;
}
