import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SpendLedger } from "./ledger.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "window-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("expires charges individually after 24 hours, including after restart", () => {
  let now = new Date("2026-12-01T12:00:00.000Z");
  const ledger = new SpendLedger(home, () => now);
  ledger.add(0.5);
  now = new Date("2026-12-01T12:59:59.999Z");
  ledger.add(1);
  now = new Date("2026-12-02T12:00:00.000Z");
  ledger.add(2);
  expect(ledger.dailyTotal()).toBe(3);
  const resumed = new SpendLedger(home, () => now);
  expect(resumed.dailyTotal()).toBe(3);
  now = new Date("2026-12-02T12:59:59.999Z");
  expect(resumed.dailyTotal()).toBe(2);
});

it("keeps a legacy hourly total until the entire bucket has expired", () => {
  writeFileSync(join(home, "ledger.json"), JSON.stringify({ buckets: { "2026-12-01T12": 1.25 } }));
  let now = new Date("2026-12-02T12:00:00Z");
  const ledger = new SpendLedger(home, () => now);
  expect(ledger.dailyTotal()).toBe(1.25);
  now = new Date("2026-12-02T13:00:00Z");
  expect(ledger.dailyTotal()).toBe(0);
});

it("retains the budget when charge details are interrupted, and prunes them with the bucket", () => {
  let now = new Date("2026-12-01T12:10:00Z");
  const ledger = new SpendLedger(home, () => now);
  ledger.add(0.5);
  ledger.add(0.75);
  const journal = join(home, "ledger-2026-12-01T12.jsonl");
  writeFileSync(journal, JSON.stringify([now.getTime(), 0.5]) + "\n[");
  now = new Date("2026-12-02T12:15:00Z");
  const resumed = new SpendLedger(home, () => now);
  expect(resumed.dailyTotal()).toBe(1.25);
  now = new Date("2026-12-03T13:00:00Z");
  resumed.add(1);
  expect(existsSync(journal)).toBe(false);
  expect(resumed.dailyTotal()).toBe(1);
});

it("ignores non-finite additions without corrupting persisted totals", () => {
  const ledger = new SpendLedger(home);
  ledger.add(0.5);
  ledger.add(Infinity);
  expect(ledger.dailyTotal()).toBe(0.5);
  expect(new SpendLedger(home).dailyTotal()).toBe(0.5);
});
