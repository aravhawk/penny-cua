import { describe, expect, it } from "vitest";
import { domainPolicy, policyAllows } from "../browser/domains.js";
import { recordedForms } from "../util/redact.js";

// Synthetic, assembled at runtime: a reserved .test domain.
const EMAIL = ["penny-signup", "example.test"].join("@");

describe("domainPolicy and policyAllows (daemon-side checks)", () => {
  it("allow no site for an allowlist that names no usable host, and every site for no allowlist", () => {
    expect(domainPolicy([" "])).toEqual([]);
    expect(domainPolicy(["not a host"])).toEqual([]);
    expect(domainPolicy(undefined)).toBeUndefined();
    expect(domainPolicy([])).toBeUndefined();
    expect(domainPolicy(["Shop.example.test"])).toEqual(["shop.example.test"]);
    expect(policyAllows("https://outside.example.test/", [])).toBe(false);
    expect(policyAllows("about:blank", [])).toBe(true);
    expect(policyAllows("https://outside.example.test/", undefined)).toBe(true);
    expect(policyAllows("https://shop.example.test/cart", ["shop.example.test"])).toBe(true);
    expect(policyAllows("https://outside.example.test/", ["shop.example.test"])).toBe(false);
  });
});

describe("recordedForms (older sidecars)", () => {
  it("reads a percent-encoded record back to its raw value as well", () => {
    expect(recordedForms(encodeURIComponent(EMAIL))).toEqual([encodeURIComponent(EMAIL), EMAIL]);
    expect(recordedForms(EMAIL)).toEqual([EMAIL]);
    expect(recordedForms("bad%E0%A4%A")).toEqual(["bad%E0%A4%A"]);
  });
});
