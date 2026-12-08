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

describe("extractAmounts next to other numbers", () => {
  it("does not join a price with a number that follows it", () => {
    expect(extractAmounts("Total $49.99 2 items").map((a) => a.value)).toEqual([49.99]);
    expect(extractAmounts("Total $49.99\n2 items").map((a) => a.value)).toEqual([49.99]);
    expect(extractAmounts("$20 3 items").map((a) => a.value)).toEqual([20]);
    expect(extractAmounts("Total $12.50 2026").map((a) => a.value)).toEqual([12.5]);
    expect(extractAmounts("$20 3000 points").map((a) => a.value)).toEqual([20]);
  });

  it("still reads a space as a thousands separator", () => {
    expect(extractAmounts("Total 1 234,56 EUR").map((a) => a.value)).toEqual([1234.56]);
    expect(extractAmounts("€1 234 567,89").map((a) => a.value)).toEqual([1234567.89]);
    expect(extractAmounts("1\u00a0234,56 EUR").map((a) => a.value)).toEqual([1234.56]);
  });
});
