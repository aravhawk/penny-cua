import { describe, expect, it } from "vitest";
import { parsePublicUrl } from "./url.js";

describe("parsePublicUrl", () => {
  it.each([
    ["pc.aravhawk.com", "https://pc.aravhawk.com"],
    ["  pc.example.com  ", "https://pc.example.com"],
    ["https://pc.example.com/", "https://pc.example.com"],
    ["https://pc.example.com/mcp?x=1#y", "https://pc.example.com"],
    ["pc.example.com:8443/path", "https://pc.example.com:8443"],
    ["http://localhost:8787", "http://localhost:8787"],
    ["localhost:8787", "http://localhost:8787"],
  ])("accepts %s as %s", (input, expected) => {
    expect(parsePublicUrl(input)).toEqual({ ok: true, url: expected });
  });

  it.each([
    ["", /enter a hostname/],
    ["pc example.com", /spaces/],
    ["http://pc.example.com", /use https:\/\/pc.example.com/],
    ["http://192.168.1.5:8787", /only accepted for localhost/],
    ["ftp://pc.example.com", /not ftp:/],
    ["https://user:pw@pc.example.com", /username and password/],
    ["https://", /not a valid/],
  ])("rejects %j with a reason", (input, reason) => {
    const parsed = parsePublicUrl(input);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.reason).toMatch(reason);
  });
});
