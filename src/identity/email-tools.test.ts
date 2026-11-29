import { afterEach, describe, expect, it } from "vitest";
import { makeTestContext, textOf, type TestContext } from "../../tests/helpers/identity.js";
import type { MailMessage, MailQuery, Mailbox } from "./email/types.js";
import { createIdentityTools } from "./tools.js";

let t: TestContext;
afterEach(() => t?.cleanup());

const NOW = new Date("2026-11-28T12:00:00Z").getTime();

function mail(partial: Partial<MailMessage> & { id: string }): MailMessage {
  return { from: "GitHub <noreply@github.com>", subject: "Your verification code", date: new Date(NOW - 20_000), text: "Your code is 482913", ...partial };
}

/** Mailbox whose contents can change between polls. */
function fakeMailbox(batches: MailMessage[][]): Mailbox & { queries: MailQuery[] } {
  const queries: MailQuery[] = [];
  let poll = 0;
  return {
    kind: "imap",
    queries,
    async fetchRecent(q) {
      queries.push(q);
      return batches[Math.min(poll++, batches.length - 1)] ?? [];
    },
  };
}

async function setup(mailbox: Mailbox | undefined) {
  let now = NOW;
  const slept: number[] = [];
  t = await makeTestContext({}, (ctx) =>
    createIdentityTools(ctx, {
      mailbox,
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    }),
  );
  return { slept, clock: () => now };
}

describe("get_email_code", () => {
  it("returns the newest code immediately and reports its origin", async () => {
    const box = fakeMailbox([[mail({ id: "old", date: new Date(NOW - 200_000), text: "code 111111" }), mail({ id: "new" })]]);
    const { slept } = await setup(box);
    const res = await t.run("get_email_code", { from: "github" });
    expect(textOf(res)).toBe('code: 482913 (from GitHub <noreply@github.com>, subject "Your verification code", 20s ago)');
    expect(res.structured).toEqual({ found: true, code: "482913" });
    expect(slept).toEqual([]);
    expect(box.queries[0]?.from).toBe("github");
    expect(box.queries[0]?.since.getTime()).toBe(NOW - 300_000);
  });

  it("polls until the mail arrives", async () => {
    const box = fakeMailbox([[], [], [mail({ id: "1", text: "Use 135790 to sign in. Verification code." })]]);
    const { slept } = await setup(box);
    const res = await t.run("get_email_code", {});
    expect(res.structured?.["code"]).toBe("135790");
    expect(slept).toEqual([3000, 3000]);
  });

  it("gives up at the timeout with guidance", async () => {
    const box = fakeMailbox([[]]);
    const { slept, clock } = await setup(box);
    const res = await t.run("get_email_code", { timeout_sec: 9 });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toMatch(/No matching email.*ask_human kind=code/);
    expect(res.structured).toEqual({ found: false });
    expect(slept).toEqual([3000, 3000, 3000]);
    expect(clock()).toBe(NOW + 9000);
  });

  it("applies sender, subject and age filters locally as well", async () => {
    const box = fakeMailbox([[mail({ id: "a", from: "Spam <x@spam.test>", text: "code 999999" }), mail({ id: "b", subject: "Newsletter", text: "code 888888" }), mail({ id: "c", date: new Date(NOW - 50_000), text: "code 777777" })]]);
    await setup(box);
    const res = await t.run("get_email_code", { from: "github.com", subject_contains: "verification", since_sec: 30, timeout_sec: 0 });
    expect(res.structured).toEqual({ found: false });
    const ok = await t.run("get_email_code", { from: "github.com", subject_contains: "verification", since_sec: 60, timeout_sec: 0 });
    expect(ok.structured?.["code"]).toBe("777777");
  });

  it("falls back to HTML-only mail", async () => {
    await setup(fakeMailbox([[mail({ id: "h", text: "", html: "<p>Your code:</p><h2>264810</h2>" })]]));
    expect((await t.run("get_email_code", {})).structured?.["code"]).toBe("264810");
  });

  it("tells the agent to ask a human when no connector is configured", async () => {
    await setup(undefined);
    const res = await t.run("get_email_code", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/No email connector.*ask_human with kind=code/);
  });

  it("reports mailbox failures as errors without crashing", async () => {
    await setup({ kind: "imap", fetchRecent: async () => Promise.reject(new Error("IMAP login failed")) });
    const res = await t.run("get_email_code", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe("IMAP login failed");
    expect(t.logs.join()).toContain("get_email_code failed");
  });

  it("validates bounds", async () => {
    await setup(fakeMailbox([[]]));
    expect(textOf(await t.run("get_email_code", { timeout_sec: 999 }))).toMatch(/Invalid arguments: timeout_sec/);
  });
});

describe("get_email_link", () => {
  const html = '<a href="https://app.acme.test/unsubscribe?x=1">Unsubscribe</a><a href="https://app.acme.test/verify?token=abcdefghijklmnopqrstuvwx">Confirm your email</a>';

  it("returns the best link plus alternates", async () => {
    await setup(fakeMailbox([[mail({ id: "l", subject: "Confirm your email", text: "", html })]]));
    const res = await t.run("get_email_link", { subject_contains: "confirm" });
    expect(res.structured).toEqual({ found: true, url: "https://app.acme.test/verify?token=abcdefghijklmnopqrstuvwx" });
    expect(textOf(res)).toMatch(/^link: https:\/\/app\.acme\.test\/verify/);
  });

  it("filters links by substring and handles absence", async () => {
    await setup(fakeMailbox([[mail({ id: "l", text: "", html })]]));
    expect((await t.run("get_email_link", { link_contains: "other.test", timeout_sec: 0 })).structured).toEqual({ found: false });
    await t.run("get_email_link", { timeout_sec: 0 });
  });
});
