import { describe, expect, it } from "vitest";
import { SecretRedactor } from "./redact.js";

describe("SecretRedactor", () => {
  it("redacts raw and encoded forms, longest first", () => {
    const r = new SecretRedactor();
    r.add("hunter2hunter2");
    r.add("hunter2");
    expect(r.redact("pw=hunter2hunter2 x")).toBe("pw=[REDACTED] x");
    expect(r.redact(Buffer.from("hunter2").toString("base64"))).toBe("[REDACTED]");
  });
  it("ignores very short values and deep-redacts objects", () => {
    const r = new SecretRedactor();
    r.add("ab");
    r.add("s3cr3t-value");
    expect(r.redactValue({ a: ["x s3cr3t-value"], b: "ab" })).toEqual({ a: ["x [REDACTED]"], b: "ab" });
  });
});
