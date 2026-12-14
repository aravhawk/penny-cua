import { describe, expect, it } from "vitest";
import { bodyText, extractCodes, extractLinks, htmlToText } from "./extract.js";

describe("extractCodes", () => {
  const cases: [string, string, string][] = [
    ["plain keyword", "Your verification code is 482913. It expires in 10 minutes.", "482913"],
    ["code on its own line", "Hi Sam,\n\nUse this code to sign in:\n\n731904\n\nThanks", "731904"],
    ["google style prefix", "G-204816 is your Google verification code.", "204816"],
    ["spaced digits", "Your security code: 123 456. Do not share it.", "123456"],
    ["dashed digits", "Enter 987-654 to continue", "987654"],
    ["4 digit pin", "Your PIN is 4821.", "4821"],
    ["8 digit code", "One-time passcode: 55667788", "55667788"],
    ["beats a year and an order number", "Order #123456 placed in 2026. Your code is 909090.", "909090"],
    ["ignores amounts", "Total: $120456. Verification code 112233.", "112233"],
    ["ignores digits inside urls", "Click https://x.example/verify/987654321 or enter code 246810", "246810"],
    ["code before the keyword", "246810 is your verification code", "246810"],
  ];
  for (const [name, body, expected] of cases) {
    it(name, () => expect(extractCodes(body)[0]).toBe(expected));
  }

  it("returns nothing for mail without a plausible code", () => {
    expect(extractCodes("Welcome! Your account was created on 2026-01-02. Call 555-0100 for help.")).toEqual([]);
    expect(extractCodes("Total $12.50 charged")).toEqual([]);
  });

  it("works on text converted from HTML", () => {
    const html = "<html><head><style>.a{color:red}</style></head><body><p>Your code:</p><h1 style='x'>664 201</h1><p>&nbsp;expires soon</p></body></html>";
    expect(extractCodes(htmlToText(html))[0]).toBe("664201");
  });
});

describe("bodyText", () => {
  it("falls back to HTML when the text part is empty", () => {
    expect(bodyText({ text: " ", html: "<p>Code <b>135790</b></p>" })).toContain("135790");
    expect(bodyText({ text: "plain" })).toBe("plain");
  });
});

describe("extractLinks", () => {
  const html = `
    <p><a href="https://app.example.com/unsubscribe?u=1">Unsubscribe</a></p>
    <a href="https://app.example.com/auth/verify?token=abcdefghijklmnopqrstuvwxyz123456&amp;e=1">Verify your email</a>
    <a href="https://app.example.com/privacy">Privacy policy</a>
    <img src="https://cdn.example.com/logo.png">
    <a href="mailto:help@example.com">Mail us</a>`;

  it("ranks the verification link first and drops junk", () => {
    const links = extractLinks({ html });
    expect(links[0]?.url).toBe("https://app.example.com/auth/verify?token=abcdefghijklmnopqrstuvwxyz123456&e=1");
    expect(links[0]?.text).toBe("Verify your email");
    expect(links.map((l) => l.url).join(" ")).not.toMatch(/unsubscribe|privacy|mailto/);
  });

  it("finds bare URLs in text and trims trailing punctuation", () => {
    const links = extractLinks({ text: "Sign in here: https://login.example.com/magic/AbCdEf0123456789AbCdEf01. Thanks" });
    expect(links[0]?.url).toBe("https://login.example.com/magic/AbCdEf0123456789AbCdEf01");
  });

  it("filters by substring", () => {
    const links = extractLinks({ text: "https://a.example.com/verify?t=1 https://b.example.org/verify?t=2", contains: "b.example.org" });
    expect(links.map((l) => l.url)).toEqual(["https://b.example.org/verify?t=2"]);
  });
});

describe("HTML entities in untrusted mail", () => {
  it("does not throw on a numeric entity outside Unicode", () => {
    expect(htmlToText("<p>Go&#99999999;now&#x110000;</p>")).toBe("Go\ufffdnow\ufffd");
    const links = extractLinks({ html: "<a href='https://x.example.com/verify?t=1'>Verify&#99999999;</a>" });
    expect(links.map((l) => l.url)).toEqual(["https://x.example.com/verify?t=1"]);
  });

  it("decodes valid numeric entities and decodes an escaped entity only once", () => {
    expect(htmlToText("<p>&#38;amp; &#x26;amp; &#38;#x41;</p>")).toBe("&amp; &amp; &#x41;");
    expect(htmlToText("<p>&#65;&#x42; &amp;lt;b&amp;gt; Tom &amp; Jerry&#39;s</p>")).toBe("AB &lt;b&gt; Tom & Jerry's");
  });
});
