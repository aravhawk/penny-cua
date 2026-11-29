import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SpendLedger } from "./ledger.js";

const dirs: string[] = [];
const home = (): string => {
  const d = mkdtempSync(join(tmpdir(), "ledger-"));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("SpendLedger", () => {
  it("sums spend over a rolling 24 hours", () => {
    let now = new Date("2026-03-01T12:30:00Z");
    const ledger = new SpendLedger(home(), () => now);
    ledger.add(0.5);
    now = new Date("2026-03-02T01:10:00Z");
    ledger.add(0.25);
    expect(ledger.dailyTotal()).toBeCloseTo(0.75);
    now = new Date("2026-03-02T12:30:00Z");
    expect(ledger.dailyTotal()).toBeCloseTo(0.25);
    now = new Date("2026-03-03T02:00:00Z");
    expect(ledger.dailyTotal()).toBe(0);
  });

  it("persists across instances and ignores non-positive amounts", () => {
    const h = home();
    const now = new Date("2026-03-01T12:00:00Z");
    new SpendLedger(h, () => now).add(1.5);
    const again = new SpendLedger(h, () => now);
    again.add(0);
    again.add(-3);
    expect(again.dailyTotal()).toBeCloseTo(1.5);
  });
});
