import { describe, expect, it } from "vitest";
import { hostCovers, isHostname, normalizeSite } from "./site.js";

describe("normalizeSite", () => {
  it("reduces URLs and hostnames to a lowercase host", () => {
    expect(normalizeSite("https://www.GitHub.com:443/login?x=1")).toBe("github.com");
    expect(normalizeSite("Accounts.Google.com.")).toBe("accounts.google.com");
    expect(normalizeSite("localhost:3000")).toBe("localhost");
  });
  it("rejects empty and unparsable input", () => {
    expect(() => normalizeSite("  ")).toThrow(/empty/);
    expect(() => normalizeSite("http://")).toThrow(/Invalid site/);
  });
});

describe("hostCovers", () => {
  it("matches the host itself and its subdomains, but not look-alikes or parents", () => {
    expect(hostCovers("github.com", "gist.github.com")).toBe(true);
    expect(hostCovers("github.com", "https://www.github.com/x")).toBe(true);
    expect(hostCovers("github.com", "evilgithub.com")).toBe(false);
    expect(hostCovers("github.com", "github.com.evil.io")).toBe(false);
    expect(hostCovers("gist.github.com", "github.com")).toBe(false);
  });
});

describe("isHostname", () => {
  it("accepts hostnames and IP addresses", () => {
    for (const host of ["github.com", "localhost", "127.0.0.1", "[::1]", "xn--bcher-kva.example", "a-b.co.uk"]) expect(isHostname(host), host).toBe(true);
  });
  it("rejects what odd input normalises to: dots, wildcards, empty labels, bad hyphens", () => {
    const pathTraversal = ["..", "..", "etc", "passwd"].join("/");
    for (const input of ["..", pathTraversal, "%2e%2e", "*.github.com", "-bad-.com", "a_b.com"]) {
      expect(isHostname(normalizeSite(input)), input).toBe(false);
    }
    expect(isHostname("")).toBe(false);
    expect(isHostname(`${"a".repeat(64)}.com`)).toBe(false);
  });
});
