import { describe, expect, it } from "vitest";
import { configSchema } from "../../config/schema.js";
import { createMailbox } from "./index.js";
import { fake } from "../../../tests/helpers/fake.js";
import { createGmailMailbox } from "./gmail.js";
import { createImapMailbox, type ImapClientLike, type ImapSettings } from "./imap.js";

const b64url = (s: string) => Buffer.from(s).toString("base64url");
const IMAP_PW = fake("imap");
const SINCE = new Date("2026-11-28T12:00:00Z");

describe("gmail mailbox", () => {
  function api() {
    const urls: string[] = [];
    const bodies: string[] = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      urls.push(u);
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (u === "https://oauth2.googleapis.com/token") {
        bodies.push(String(init?.body));
        return json({ access_token: "ACCESS", expires_in: 3600 });
      }
      expect((init?.headers as Record<string, string>)["authorization"]).toBe("Bearer ACCESS");
      if (u.includes("/messages?")) return json({ messages: [{ id: "m1" }, { id: "m2" }] });
      if (u.includes("/messages/m1")) {
        return json({
          id: "m1",
          internalDate: String(new Date("2026-11-28T12:05:00Z").getTime()),
          payload: {
            headers: [{ name: "From", value: "GitHub <noreply@github.com>" }, { name: "Subject", value: "Your code" }],
            mimeType: "multipart/alternative",
            parts: [
              { mimeType: "text/plain", body: { data: b64url("Your code is 123456") } },
              { mimeType: "text/html", body: { data: b64url("<b>Your code is 123456</b>") } },
            ],
          },
        });
      }
      return json({ id: "m2", internalDate: String(new Date("2026-11-28T11:00:00Z").getTime()), payload: { headers: [], mimeType: "text/plain", body: { data: b64url("old") } } });
    }) as typeof fetch;
    return { impl, urls, bodies };
  }

  it("refreshes the token, queries with after/from/subject and decodes MIME parts", async () => {
    const { impl, urls, bodies } = api();
    const mb = createGmailMailbox(async () => ({ clientId: "cid", clientSecret: "csec", refreshToken: "rtok", user: "me" }), impl, () => 0);
    const msgs = await mb.fetchRecent({ since: SINCE, from: "github.com", subjectContains: "code" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ id: "m1", from: "GitHub <noreply@github.com>", subject: "Your code", text: "Your code is 123456", html: "<b>Your code is 123456</b>" });
    const list = decodeURIComponent(urls.find((u) => u.includes("/messages?"))!);
    expect(list).toContain(`after:${SINCE.getTime() / 1000}`);
    expect(list).toContain('from:"github.com"');
    expect(list).toContain('subject:"code"');
    expect(bodies[0]).toContain("grant_type=refresh_token");
    await mb.fetchRecent({ since: SINCE });
    expect(urls.filter((u) => u.startsWith("https://oauth2"))).toHaveLength(1);
  });

  it("reports auth and API failures without leaking credentials", async () => {
    const fail = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    const mb = createGmailMailbox(async () => ({ clientId: "cid", clientSecret: "SECRET-X", refreshToken: "RTOK-Y", user: "me" }), fail);
    const err = await mb.fetchRecent({ since: SINCE }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/token refresh failed \(HTTP 401\)/);
    expect((err as Error).message).not.toMatch(/SECRET-X|RTOK-Y/);
  });
});

describe("imap mailbox", () => {
  const raw = (subject: string, date: string, body: string) =>
    Buffer.from(`From: Acme <no-reply@acme.test>\r\nSubject: ${subject}\r\nDate: ${date}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${body}`);

  function fake(messages: { uid: number; source: Buffer }[]) {
    const log: string[] = [];
    let settings: ImapSettings | undefined;
    const client: ImapClientLike = {
      connect: async () => void log.push("connect"),
      getMailboxLock: async (path) => {
        log.push(`lock ${path}`);
        return { release: () => void log.push("release") };
      },
      search: async (q) => {
        log.push(`search ${Object.keys(q).join(",")}`);
        return messages.map((m) => m.uid);
      },
      fetch: async function* (range) {
        for (const m of messages.filter((x) => range.includes(x.uid))) yield { uid: m.uid, source: m.source };
      },
      logout: async () => void log.push("logout"),
    };
    return { factory: (s: ImapSettings) => ((settings = s), client), log, settings: () => settings };
  }

  it("connects per poll, filters by exact time and parses the MIME body", async () => {
    const f = fake([
      { uid: 1, source: raw("Old code", "Sat, 28 Nov 2026 10:00:00 +0000", "code 111111") },
      { uid: 2, source: raw("Your Acme code", "Sat, 28 Nov 2026 12:30:00 +0000", "Your code is 482=\r\n913") },
    ]);
    const mb = createImapMailbox(async () => ({ host: "imap.test", port: 993, secure: true, user: "me", password: "pw", mailbox: "INBOX" }), f.factory);
    const msgs = await mb.fetchRecent({ since: SINCE, from: "acme", subjectContains: "code" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ id: "2", subject: "Your Acme code" });
    expect(msgs[0]?.from).toContain("no-reply@acme.test");
    expect(msgs[0]?.text.trim()).toBe("Your code is 482913");
    expect(f.log).toEqual(["connect", "lock INBOX", "search since,from,subject", "release", "logout"]);
  });

  it("releases the lock and logs out when fetching fails", async () => {
    const f = fake([]);
    const broken = f.factory(null as never);
    broken.search = async () => {
      throw new Error("boom");
    };
    const mb = createImapMailbox(async () => ({ host: "h", port: 1, secure: true, user: "u", password: "p", mailbox: "INBOX" }), () => broken);
    await expect(mb.fetchRecent({ since: SINCE })).rejects.toThrow("boom");
    expect(f.log).toContain("release");
    expect(f.log).toContain("logout");
  });
});

describe("createMailbox", () => {
  it("returns undefined without configuration, prefers IMAP, and resolves env secrets lazily", async () => {
    expect(createMailbox(configSchema.parse({}).email)).toBeUndefined();
    const cfg = configSchema.parse({
      email: {
        imap: { host: "imap.test", user: "me", password: { env: "TEST_IMAP_PW" } },
        gmail: { clientId: "a", clientSecret: "b", refreshToken: "c" },
      },
    }).email;
    const seen: ImapSettings[] = [];
    const mb = createMailbox(cfg, {
      imapFactory: (s) => {
        seen.push(s);
        return { connect: async () => {}, getMailboxLock: async () => ({ release() {} }), search: async () => [], fetch: async function* () {}, logout: async () => {} };
      },
    });
    expect(mb?.kind).toBe("imap");
    delete process.env["TEST_IMAP_PW"];
    await expect(mb!.fetchRecent({ since: SINCE })).rejects.toThrow(/email.imap.password is not set/);
    process.env["TEST_IMAP_PW"] = IMAP_PW;
    await mb!.fetchRecent({ since: SINCE });
    expect(seen[0]).toMatchObject({ host: "imap.test", port: 993, secure: true, password: IMAP_PW, mailbox: "INBOX" });
    delete process.env["TEST_IMAP_PW"];
    expect(createMailbox(configSchema.parse({ email: { gmail: { clientId: "a", clientSecret: "b", refreshToken: "c" } } }).email)?.kind).toBe("gmail");
  });
});
