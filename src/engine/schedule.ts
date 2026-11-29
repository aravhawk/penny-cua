import type { Config } from "../config/schema.js";

export type OffPeakConfig = Config["schedule"]["offPeak"];

const HOUR_MS = 3_600_000;
const MAX_LOOKAHEAD_HOURS = 8 * 24;

function inWindow(hour: number, startHour: number, endHour: number): boolean {
  return startHour <= endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour;
}

/** True when `date` falls in a configured peak (pricier) window. Windows are UTC hours, [start, end). */
export function isPeak(date: Date, cfg: OffPeakConfig): boolean {
  const weekday = date.getUTCDay();
  if (cfg.peakWeekdaysOnly && (weekday === 0 || weekday === 6)) return false;
  const hour = date.getUTCHours();
  return cfg.peakWindowsUtc.some((w) => inWindow(hour, w.startHour, w.endHour));
}

/** Earliest instant at or after `date` that is not peak (`date` itself when it already is off-peak). */
export function nextOffPeak(date: Date, cfg: OffPeakConfig): Date {
  if (!isPeak(date, cfg)) return new Date(date);
  const hourStart = Math.floor(date.getTime() / HOUR_MS) * HOUR_MS;
  for (let i = 1; i <= MAX_LOOKAHEAD_HOURS; i++) {
    const candidate = new Date(hourStart + i * HOUR_MS);
    if (!isPeak(candidate, cfg)) return candidate;
  }
  return new Date(date);
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** One-line human description of the peak windows. */
export function describeWindow(cfg: OffPeakConfig): string {
  if (cfg.peakWindowsUtc.length === 0) return "No peak pricing windows are configured.";
  const windows = cfg.peakWindowsUtc.map((w) => `${pad(w.startHour)}:00\u2013${pad(w.endHour)}:00`).join(" and ");
  const days = cfg.peakWeekdaysOnly ? ", Mon\u2013Fri" : "";
  return `Peak (pricier) windows: ${windows} UTC${days}. Off-peak is cheaper.`;
}
