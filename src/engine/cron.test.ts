import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskSpec } from "../types.js";
import { silentLogger } from "../util/logger.js";
import { cronMatches, nextCronRun, parseCron, Scheduler } from "./cron.js";

const at = (iso: string): Date => new Date(iso);
const matches = (expr: string, iso: string, tz = "UTC"): boolean => cronMatches(parseCron(expr), at(iso), tz);

describe("parseCron", () => {
  it("supports wildcards, lists, ranges, steps and names", () => {
    const spec = parseCron("*/15 9-17/4 1,15 JAN-MAR mon-fri");
    expect([...spec.minutes]).toEqual([0, 15, 30, 45]);
    expect([...spec.hours]).toEqual([9, 13, 17]);
    expect([...spec.daysOfMonth]).toEqual([1, 15]);
    expect([...spec.months]).toEqual([1, 2, 3]);
    expect([...spec.daysOfWeek]).toEqual([1, 2, 3, 4, 5]);
  });

  it("treats 7 as Sunday and a/n as a to max", () => {
    expect([...parseCron("5/20 * * * 7").minutes]).toEqual([5, 25, 45]);
    expect([...parseCron("0 0 * * 5-7").daysOfWeek].sort()).toEqual([0, 5, 6]);
  });

  it("rejects malformed expressions with precise messages", () => {
    expect(() => parseCron("* * * *")).toThrow(/5 fields, got 4/);
    expect(() => parseCron("")).toThrow(/5 fields, got 0/);
    expect(() => parseCron("60 * * * *")).toThrow(/minute: 60 is outside 0-59/);
    expect(() => parseCron("* 25 * * *")).toThrow(/hour/);
    expect(() => parseCron("* * 0 * *")).toThrow(/day-of-month/);
    expect(() => parseCron("* * * 13 *")).toThrow(/month/);
    expect(() => parseCron("5-1 * * * *")).toThrow(/reversed/);
    expect(() => parseCron("*/0 * * * *")).toThrow(/step/);
    expect(() => parseCron("a * * * *")).toThrow(/invalid value/);
    expect(() => parseCron("1,,2 * * * *")).toThrow(/empty/);
  });
});

describe("cronMatches", () => {
  it("matches wall-clock fields in the requested zone", () => {
    expect(matches("30 9 * * *", "2026-07-01T09:30:45Z")).toBe(true);
    expect(matches("30 9 * * *", "2026-07-01T14:30:00Z", "America/Chicago")).toBe(true);
    expect(matches("30 9 * * *", "2026-07-01T09:30:00Z", "America/Chicago")).toBe(false);
    expect(matches("0 9 * * *", "2026-07-01T00:00:00Z", "Asia/Kolkata")).toBe(false);
    expect(matches("30 5 * * *", "2026-07-01T00:00:00Z", "Asia/Kolkata")).toBe(true);
  });

  it("uses OR when both day-of-month and day-of-week are restricted, AND otherwise", () => {
    expect(matches("0 0 13 * 5", "2026-03-13T00:00:00Z")).toBe(true);
    expect(matches("0 0 13 * 5", "2026-03-20T00:00:00Z")).toBe(true);
    expect(matches("0 0 13 * 5", "2026-03-14T00:00:00Z")).toBe(false);
    expect(matches("0 0 * * 5", "2026-03-20T00:00:00Z")).toBe(true);
    expect(matches("0 0 */2 * 5", "2026-03-20T00:00:00Z")).toBe(false);
    expect(matches("0 0 13 * *", "2026-03-20T00:00:00Z")).toBe(false);
  });
});

describe("nextCronRun", () => {
  it("finds the next matching minute strictly after the given time", () => {
    const spec = parseCron("*/10 * * * *");
    expect(nextCronRun(spec, at("2026-03-02T10:00:00Z"), "UTC")?.toISOString()).toBe("2026-03-02T10:10:00.000Z");
    expect(nextCronRun(spec, at("2026-03-02T10:09:59Z"), "UTC")?.toISOString()).toBe("2026-03-02T10:10:00.000Z");
  });

  it("skips days and months efficiently", () => {
    expect(nextCronRun(parseCron("0 8 29 2 *"), at("2026-03-02T00:00:00Z"), "UTC")?.toISOString()).toBe("2028-02-29T08:00:00.000Z");
    expect(nextCronRun(parseCron("15 3 * * mon"), at("2026-03-02T03:15:00Z"), "UTC")?.toISOString()).toBe("2026-03-09T03:15:00.000Z");
  });

  it("returns undefined for impossible dates", () => {
    expect(nextCronRun(parseCron("0 0 31 2 *"), at("2026-01-01T00:00:00Z"), "UTC")).toBeUndefined();
  });

  it("respects the time zone, including half-hour offsets", () => {
    expect(nextCronRun(parseCron("0 9 * * *"), at("2026-03-02T12:00:00Z"), "America/Chicago")?.toISOString()).toBe("2026-03-02T15:00:00.000Z");
    expect(nextCronRun(parseCron("0 9 * * *"), at("2026-03-02T12:00:00Z"), "Asia/Kolkata")?.toISOString()).toBe("2026-03-03T03:30:00.000Z");
  });

  it("is DST-aware: 02:30 does not exist on spring-forward day and the next run is the following day", () => {
    const spec = parseCron("30 2 * * *");
    expect(nextCronRun(spec, at("2026-03-07T12:00:00Z"), "America/Chicago")?.toISOString()).toBe("2026-03-09T07:30:00.000Z");
    expect(nextCronRun(parseCron("30 3 * * *"), at("2026-03-07T12:00:00Z"), "America/Chicago")?.toISOString()).toBe("2026-03-08T08:30:00.000Z");
  });

  it("keeps wall-clock time across the fall-back transition", () => {
    const spec = parseCron("0 9 * * *");
    expect(nextCronRun(spec, at("2026-10-31T15:00:00Z"), "America/Chicago")?.toISOString()).toBe("2026-11-01T15:00:00.000Z");
    expect(nextCronRun(spec, at("2026-11-01T15:00:00Z"), "America/Chicago")?.toISOString()).toBe("2026-11-02T15:00:00.000Z");
  });
});

describe("Scheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const entry = (over: Record<string, unknown> = {}) => ({ name: "daily", cron: "0 9 * * *", timezone: "UTC", task: { prompt: "do it", maxSteps: 5 }, enabled: true, ...over });

  it("fires once per matching minute with cron metadata", async () => {
    vi.setSystemTime(at("2026-03-02T08:59:50Z"));
    const submitted: Array<{ spec: TaskSpec; at: string }> = [];
    const scheduler = new Scheduler({ entries: [entry()], logger: silentLogger, tickMs: 10_000, submit: async (spec, info) => void submitted.push({ spec, at: info.scheduledFor.toISOString() }) });
    scheduler.start();
    expect(submitted).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ at: "2026-03-02T09:00:00.000Z", spec: { prompt: "do it", maxSteps: 5, metadata: { cron: "daily" } } });
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    expect(submitted).toHaveLength(2);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    expect(submitted).toHaveLength(2);
  });

  it("fires once during the repeated hour on DST fall-back", async () => {
    vi.setSystemTime(at("2026-11-01T05:59:00Z"));
    const submitted: string[] = [];
    const scheduler = new Scheduler({ entries: [entry({ cron: "30 1 * * *", timezone: "America/Chicago" })], logger: silentLogger, tickMs: 15_000, submit: async (_s, i) => void submitted.push(i.scheduledFor.toISOString()) });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(3 * 3600_000);
    expect(submitted).toEqual(["2026-11-01T06:30:00.000Z"]);
    scheduler.stop();
  });

  it("skips disabled and invalid entries, and survives submit errors", async () => {
    vi.setSystemTime(at("2026-03-02T08:59:30Z"));
    const errors: string[] = [];
    const logger = { ...silentLogger, error: (m: string) => void errors.push(m) };
    let calls = 0;
    const scheduler = new Scheduler({
      entries: [entry({ name: "off", enabled: false }), entry({ name: "bad", cron: "nope" }), entry({ name: "badtz", timezone: "Mars/Base" }), entry({ name: "boom" })],
      logger,
      tickMs: 10_000,
      submit: async () => {
        calls++;
        throw new Error("queue full");
      },
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(1);
    expect(errors).toEqual(expect.arrayContaining(["skipping cron entry", "cron submit failed"]));
    scheduler.stop();
  });
});

describe("day-of-week 7 with a step", () => {
  it("means Sunday instead of an entry that never fires", () => {
    expect([...parseCron("0 9 * * 7/2").daysOfWeek]).toEqual([0]);
    expect([...parseCron("0 9 * * 7").daysOfWeek]).toEqual([0]);
    expect([...parseCron("0 9 * * 1/2").daysOfWeek].sort()).toEqual([1, 3, 5]);
    expect(nextCronRun(parseCron("0 9 * * 7/2"), new Date("2026-12-08T12:00:00Z"), "UTC")?.toISOString()).toBe("2026-12-13T09:00:00.000Z");
  });
});
