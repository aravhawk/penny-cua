import { z } from "zod";
import type { MailMessage, MailQuery, Mailbox } from "./types.js";

export interface GmailSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** "me" or an address. */
  user: string;
}

const tokenResponse = z.object({ access_token: z.string(), expires_in: z.number().optional() });
const listResponse = z.object({ messages: z.array(z.object({ id: z.string() })).optional() });

interface Part {
  mimeType?: string;
  body?: { data?: string };
  parts?: Part[];
  headers?: { name: string; value: string }[];
}
const partSchema: z.ZodType<Part> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    body: z.object({ data: z.string().optional() }).optional(),
    parts: z.array(partSchema).optional(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  }),
);
const messageResponse = z.object({ id: z.string(), internalDate: z.string().optional(), payload: partSchema });

const decode = (data: string | undefined): string => (data ? Buffer.from(data, "base64url").toString("utf8") : "");

function collect(part: Part, mime: string): string {
  if (part.mimeType === mime) return decode(part.body?.data);
  for (const child of part.parts ?? []) {
    const found = collect(child, mime);
    if (found) return found;
  }
  return "";
}

/**
 * Gmail API mailbox (read-only scope is enough). Exchanges the refresh token for short-lived access
 * tokens, lists recent messages with a search query, and decodes text/plain and text/html parts.
 */
export function createGmailMailbox(resolveSettings: () => Promise<GmailSettings>, fetchFn: typeof fetch = fetch, now: () => number = Date.now): Mailbox {
  let token: { value: string; expiresAt: number } | undefined;

  async function accessToken(s: GmailSettings): Promise<string> {
    if (token && token.expiresAt > now() + 30_000) return token.value;
    const res = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken }),
    });
    if (!res.ok) throw new Error(`Gmail OAuth token refresh failed (HTTP ${res.status}). Check clientId, clientSecret and refreshToken.`);
    const parsed = tokenResponse.parse(await res.json());
    token = { value: parsed.access_token, expiresAt: now() + (parsed.expires_in ?? 300) * 1000 };
    return token.value;
  }

  async function api(s: GmailSettings, path: string): Promise<unknown> {
    const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(s.user)}/${path}`, {
      headers: { authorization: `Bearer ${await accessToken(s)}` },
    });
    if (!res.ok) throw new Error(`Gmail API request failed (HTTP ${res.status})`);
    return res.json();
  }

  return {
    kind: "gmail",
    async fetchRecent(query: MailQuery): Promise<MailMessage[]> {
      const s = await resolveSettings();
      const terms = [`after:${Math.floor(query.since.getTime() / 1000)}`];
      if (query.from) terms.push(`from:"${query.from.replace(/"/g, "")}"`);
      if (query.subjectContains) terms.push(`subject:"${query.subjectContains.replace(/"/g, "")}"`);
      const list = listResponse.parse(await api(s, `messages?maxResults=10&q=${encodeURIComponent(terms.join(" "))}`));
      const out: MailMessage[] = [];
      for (const { id } of list.messages ?? []) {
        const msg = messageResponse.parse(await api(s, `messages/${encodeURIComponent(id)}?format=full`));
        const header = (name: string) => msg.payload.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
        const date = msg.internalDate ? new Date(Number(msg.internalDate)) : new Date(header("date"));
        if (date < query.since) continue;
        const html = collect(msg.payload, "text/html");
        out.push({ id, from: header("from"), subject: header("subject"), date, text: collect(msg.payload, "text/plain"), ...(html ? { html } : {}) });
      }
      return out.sort((a, b) => b.date.getTime() - a.date.getTime());
    },
  };
}
