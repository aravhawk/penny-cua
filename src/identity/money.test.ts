import { describe, expect, it } from "vitest";
import { extractAmounts, parseMoney, tolerance } from "./money.js";

describe("parseMoney", () => {
  it.each([
    ["49.99", 49.99],
    ["$1,234.56", 1234.56],
    ["1.234,56 €", 1234.56],
    ["1 234,56", 1234.56],
    ["12", 12],
    ["12,5", 12.5],
    ["1,234", 1234],
    ["¥1,200", 1200],
  ])("%s", (raw, expected) => expect(parseMoney(raw)).toBe(expected));
  it("returns undefined without digits", () => expect(parseMoney("free")).toBeUndefined());
});

describe("extractAmounts", () => {
  it("reads symbols and ISO codes on either side", () => {
    expect(extractAmounts("Total $49.99")).toEqual([{ value: 49.99, codes: ["USD", "CAD", "AUD", "NZD", "SGD", "HKD", "MXN"] }]);
    expect(extractAmounts("Total 49,99 EUR")).toEqual([{ value: 49.99, codes: ["EUR"] }]);
    expect(extractAmounts("Subtotal £10.00 Total £12.50").map((a) => a.value)).toEqual([10, 12.5]);
  });
  it("ignores bare numbers", () => expect(extractAmounts("3 items, order 123")).toEqual([]));
});

describe("tolerance", () => {
  it("is half a percent with a one cent floor", () => {
    expect(tolerance(10)).toBe(0.05);
    expect(tolerance(0.5)).toBe(0.01);
    expect(tolerance(1000)).toBe(5);
  });
});
