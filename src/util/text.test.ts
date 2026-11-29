import { describe, expect, it } from "vitest";
import { sha256Hex } from "./hash.js";
import { escapeHtml, truncate } from "./text.js";

describe("text helpers", () => {
  it("truncates with an ellipsis and leaves short text alone", () => {
    expect(truncate("abcdef", 4)).toBe("abc\u2026");
    expect(truncate("abc", 4)).toBe("abc");
  });
  it("escapes HTML metacharacters", () => {
    expect(escapeHtml(`<a href="x">Tom & 'Jerry'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;");
  });
  it("hashes with SHA-256", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
