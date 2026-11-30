import { describe, expect, it } from "vitest";
import { parseWebUrl } from "./url.js";

describe("parseWebUrl", () => {
  it.each([
    ["cc.example.com", "https://cc.example.com"],
    ["  cc.example.com  ", "https://cc.example.com"],
    ["cc.example.com/", "https://cc.example.com"],
    ["https://cc.example.com//", "https://cc.example.com"],
    ["HTTPS://CC.example.com", "https://cc.example.com"],
    ["cc.example.com:8443/mcp/", "https://cc.example.com:8443/mcp"],
    ["https://hooks.example.com/notify?token=abc&channel=ops", "https://hooks.example.com/notify?token=abc&channel=ops"],
    ["http://cc.example.com", "http://cc.example.com"],
    ["localhost:8787", "http://localhost:8787"],
    ["127.0.0.1:8787", "http://127.0.0.1:8787"],
    ["[::1]:8787", "http://[::1]:8787"],
  ])("%j becomes %j", (input, expected) => {
    expect(parseWebUrl(input)).toEqual({ ok: true, url: expected });
  });

  it("keeps only the origin when asked", () => {
    expect(parseWebUrl("cc.example.com/mcp?x=1", { originOnly: true })).toEqual({ ok: true, url: "https://cc.example.com" });
  });

  it.each([
    ["", /enter a host/],
    ["   ", /enter a host/],
    ["not a url", /spaces/],
    ["ftp://example.com", /use https/],
    ["https://user:pw@example.com", /user name and password/],
    ["https://", /not a web address/],
  ])("rejects %j with a reason", (input, reason) => {
    const parsed = parseWebUrl(input);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toMatch(reason);
  });
});
