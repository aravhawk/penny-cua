import { describe, expect, it } from "vitest";
import { normalizeUrl } from "./url.js";

describe("normalizeUrl", () => {
  it.each([
    ["cc.example.com", "https://cc.example.com"],
    ["  cc.example.com  ", "https://cc.example.com"],
    ["cc.example.com/", "https://cc.example.com"],
    ["https://cc.example.com//", "https://cc.example.com"],
    ["HTTPS://CC.example.com", "https://cc.example.com"],
    ["cc.example.com:8443/mcp/", "https://cc.example.com:8443/mcp"],
    ["http://cc.example.com", "http://cc.example.com"],
    ["localhost:8787", "http://localhost:8787"],
    ["127.0.0.1:8787", "http://127.0.0.1:8787"],
    ["[::1]:8787", "http://[::1]:8787"],
  ])("%j becomes %j", (input, expected) => {
    expect(normalizeUrl(input)).toBe(expected);
  });

  it.each(["", "   ", "not a url", "ftp://example.com", "mailto:a@b.c", "https://", "http://exa mple.com"])("rejects %j", (input) => {
    expect(normalizeUrl(input)).toBeUndefined();
  });
});
