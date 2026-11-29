import { describe, expect, it } from "vitest";
import { configSchema } from "../config/schema.js";
import { describeWindow, isPeak, nextOffPeak } from "./schedule.js";

const cfg = configSchema.parse({}).schedule.offPeak;
const at = (iso: string): Date => new Date(iso);

describe("isPeak", () => {
  it("is peak inside weekday windows [start, end) in UTC", () => {
    expect(isPeak(at("2026-03-02T01:00:00Z"), cfg)).toBe(true);
    expect(isPeak(at("2026-03-02T03:59:59Z"), cfg)).toBe(true);
    expect(isPeak(at("2026-03-02T04:00:00Z"), cfg)).toBe(false);
    expect(isPeak(at("2026-03-02T06:30:00Z"), cfg)).toBe(true);
    expect(isPeak(at("2026-03-02T10:00:00Z"), cfg)).toBe(false);
    expect(isPeak(at("2026-03-02T00:30:00Z"), cfg)).toBe(false);
  });

  it("ignores weekends when peakWeekdaysOnly, and not otherwise", () => {
    expect(isPeak(at("2026-03-07T02:00:00Z"), cfg)).toBe(false);
    expect(isPeak(at("2026-03-08T07:00:00Z"), cfg)).toBe(false);
    expect(isPeak(at("2026-03-07T02:00:00Z"), { ...cfg, peakWeekdaysOnly: false })).toBe(true);
  });

  it("supports windows that wrap past midnight", () => {
    const wrap = { ...cfg, peakWindowsUtc: [{ startHour: 22, endHour: 2 }] };
    expect(isPeak(at("2026-03-02T23:00:00Z"), wrap)).toBe(true);
    expect(isPeak(at("2026-03-03T01:00:00Z"), wrap)).toBe(true);
    expect(isPeak(at("2026-03-03T02:00:00Z"), wrap)).toBe(false);
  });
});

describe("nextOffPeak", () => {
  it("returns the same instant when already off-peak", () => {
    const d = at("2026-03-02T12:15:00Z");
    expect(nextOffPeak(d, cfg).toISOString()).toBe(d.toISOString());
  });

  it("jumps to the end of the current window", () => {
    expect(nextOffPeak(at("2026-03-02T02:30:00Z"), cfg).toISOString()).toBe("2026-03-02T04:00:00.000Z");
    expect(nextOffPeak(at("2026-03-02T09:59:59Z"), cfg).toISOString()).toBe("2026-03-02T10:00:00.000Z");
  });

  it("handles adjacent windows and weekend rollover", () => {
    const adjacent = { ...cfg, peakWindowsUtc: [{ startHour: 1, endHour: 4 }, { startHour: 4, endHour: 8 }] };
    expect(nextOffPeak(at("2026-03-02T02:00:00Z"), adjacent).toISOString()).toBe("2026-03-02T08:00:00.000Z");
    const fridayNight = { ...cfg, peakWindowsUtc: [{ startHour: 20, endHour: 24 }] };
    expect(nextOffPeak(at("2026-03-06T21:00:00Z"), fridayNight).toISOString()).toBe("2026-03-07T00:00:00.000Z");
  });

  it("gives up gracefully when everything is peak", () => {
    const always = { ...cfg, peakWeekdaysOnly: false, peakWindowsUtc: [{ startHour: 0, endHour: 24 }] };
    const d = at("2026-03-02T02:00:00Z");
    expect(nextOffPeak(d, always).toISOString()).toBe(d.toISOString());
  });
});

describe("describeWindow", () => {
  it("lists the windows", () => {
    expect(describeWindow(cfg)).toBe("Peak (pricier) windows: 01:00\u201304:00 and 06:00\u201310:00 UTC, Mon\u2013Fri. Off-peak is cheaper.");
    expect(describeWindow({ ...cfg, peakWindowsUtc: [] })).toContain("No peak");
  });
});
