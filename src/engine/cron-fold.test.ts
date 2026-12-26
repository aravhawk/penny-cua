import { expect, it, vi } from "vitest";
import { silentLogger } from "../util/logger.js";
import { Scheduler } from "./cron.js";

it("fires each matching wall minute once across fall-back, even with several runs per hour", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T05:59:00Z"));
  const fired: string[] = [];
  const scheduler = new Scheduler({
    entries: [{ name: "poll", cron: "0,30 1,2 * * *", timezone: "America/Chicago", task: { prompt: "poll" }, enabled: true }],
    logger: silentLogger,
    tickMs: 60_000,
    submit: async (_, info) => void fired.push(info.scheduledFor.toISOString()),
  });
  try {
    scheduler.start();
    await vi.advanceTimersByTimeAsync(121 * 60_000);
    expect(fired).toEqual(["2026-11-01T06:00:00.000Z", "2026-11-01T06:30:00.000Z", "2026-11-01T08:00:00.000Z"]);
    vi.setSystemTime(new Date("2026-11-02T06:59:00Z"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fired.at(-1)).toBe("2026-11-02T07:00:00.000Z");
  } finally {
    scheduler.stop();
    vi.useRealTimers();
  }
});
