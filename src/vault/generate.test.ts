import { describe, expect, it } from "vitest";
import { PASSPHRASE_WORDS, SITE_FRIENDLY_SYMBOLS, generatePassphrase, generatePassword, randomBelow } from "./generate.js";
import { WORDLIST } from "./wordlist.js";

describe("randomBelow", () => {
  it("stays in range and covers the whole range", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 600; i++) seen.add(randomBelow(6));
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });
  it("is roughly uniform for a non power of two (no modulo bias)", () => {
    const real = [0, 0, 0];
    for (let i = 0; i < 30000; i++) real[randomBelow(3)]! += 1;
    for (const c of real) expect(Math.abs(c - 10000)).toBeLessThan(600);
  });
  it("rejects invalid bounds", () => {
    expect(() => randomBelow(0)).toThrow();
    expect(() => randomBelow(1.5)).toThrow();
  });
});

describe("generatePassword", () => {
  it("defaults to 24 chars with every class present", () => {
    for (let i = 0; i < 50; i++) {
      const p = generatePassword();
      expect(p).toHaveLength(24);
      expect(p).toMatch(/[a-z]/);
      expect(p).toMatch(/[A-Z]/);
      expect(p).toMatch(/[0-9]/);
      expect([...p].some((c) => SITE_FRIENDLY_SYMBOLS.includes(c))).toBe(true);
    }
  });
  it("honours length, symbols=false and custom symbol sets", () => {
    expect(generatePassword({ length: 12, symbols: false })).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(generatePassword({ length: 40, symbols: "#" })).toMatch(/^[A-Za-z0-9#]{40}$/);
  });
  it("can avoid look-alike characters", () => {
    for (let i = 0; i < 30; i++) expect(generatePassword({ length: 64, avoidAmbiguous: true })).not.toMatch(/[O0oIl1|]/);
  });
  it("validates options", () => {
    expect(() => generatePassword({ length: 4 })).toThrow(/length/);
    expect(() => generatePassword({ length: 200 })).toThrow(/length/);
    expect(() => generatePassword({ lower: false, upper: false, digits: false, symbols: false })).toThrow(/class/);
  });
  it("does not repeat", () => {
    expect(new Set(Array.from({ length: 100 }, () => generatePassword())).size).toBe(100);
  });
});

describe("generatePassphrase", () => {
  it("uses EFF words, capitalised, with a numeric tail by default", () => {
    const words = new Set(WORDLIST);
    expect(WORDLIST).toHaveLength(7776);
    const phrase = generatePassphrase();
    const parts = phrase.split("-");
    expect(parts).toHaveLength(7);
    for (const part of parts.slice(0, 6)) expect(words.has(part.toLowerCase())).toBe(true);
    expect(parts[6]).toMatch(/^\d{2}$/);
    expect(phrase).toMatch(/[A-Z]/);
  });
  it("never contains the separator inside a word", () => {
    expect(PASSPHRASE_WORDS.some((word) => word.includes("-"))).toBe(false);
    expect(PASSPHRASE_WORDS.every((word) => /^[a-z]+$/.test(word))).toBe(true);
    expect(PASSPHRASE_WORDS.length).toBeGreaterThan(7700);
    for (const word of ["drop-down", "felt-tip", "t-shirt", "yo-yo"]) expect(PASSPHRASE_WORDS).not.toContain(word);
  });
  it("splits back into exactly the requested number of words", () => {
    for (let i = 0; i < 500; i++) expect(generatePassphrase({ words: 5 }).split("-")).toHaveLength(6);
  });
  it("supports plain mode and a custom word count", () => {
    const phrase = generatePassphrase({ words: 4, separator: " ", policyFriendly: false });
    expect(phrase.split(" ")).toHaveLength(4);
    expect(phrase).toBe(phrase.toLowerCase());
    expect(() => generatePassphrase({ words: 2 })).toThrow(/word count/);
  });
});
