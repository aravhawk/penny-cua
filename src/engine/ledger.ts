import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "../util/fs.js";

const HOUR_MS = 3_600_000;
type Charge = [time: number, usd: number];

/**
 * Rolling 24 h spend shared by all tasks. Keep the hourly totals readable by older
 * versions and load individual charges only for the hour straddling the cutoff.
 */
export class SpendLedger {
  private readonly file: string;
  private readonly buckets: Record<string, number>;
  private boundary?: { key: string; charges?: Charge[] };

  constructor(
    private readonly home: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = join(home, "ledger.json");
    this.buckets = readJsonFile<{ buckets: Record<string, number> }>(this.file, { buckets: {} }).buckets;
  }

  add(usd: number): void {
    if (!(usd > 0) || !Number.isFinite(usd)) return;
    const now = this.now();
    const key = this.key(now);
    this.buckets[key] = (this.buckets[key] ?? 0) + usd;
    this.prune(now);
    writeJsonFile(this.file, { buckets: this.buckets });
    appendFileSync(this.details(key), JSON.stringify([now.getTime(), usd]) + "\n", { mode: 0o600 });
    if (this.boundary?.key === key) this.boundary = undefined;
  }

  dailyTotal(): number {
    const cutoff = this.now().getTime() - 24 * HOUR_MS;
    const hour = this.key(new Date(cutoff));
    let total = 0;
    for (const [key, usd] of Object.entries(this.buckets)) {
      if (key > hour) total += usd;
      else if (key === hour) total += this.remaining(key, usd, cutoff);
    }
    return total;
  }

  private remaining(key: string, total: number, cutoff: number): number {
    if (this.boundary?.key !== key) this.boundary = { key, charges: this.readCharges(key, total) };
    // Legacy buckets and interrupted writes lack exact times. Count the full
    // hour until it expires so the daily budget never resets early.
    if (!this.boundary.charges) return total;
    let remaining = 0;
    for (const [time, usd] of this.boundary.charges) if (time > cutoff) remaining += usd;
    return remaining;
  }

  private readCharges(key: string, total: number): Charge[] | undefined {
    const file = this.details(key);
    if (!existsSync(file)) return undefined;
    const charges: Charge[] = [];
    let recorded = 0;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const [time, usd] = JSON.parse(line) as Charge;
        if (!Number.isFinite(time) || this.key(new Date(time)) !== key || !Number.isFinite(usd) || usd <= 0) return undefined;
        charges.push([time, usd]);
        recorded += usd;
      } catch {
        return undefined;
      }
    }
    return recorded === total ? charges : undefined;
  }

  private prune(now: Date): void {
    const cutoff = this.key(new Date(now.getTime() - 48 * HOUR_MS));
    for (const key of Object.keys(this.buckets)) {
      if (key >= cutoff) continue;
      if (/^\d{4}-\d\d-\d\dT\d\d$/.test(key)) rmSync(this.details(key), { force: true });
      delete this.buckets[key];
    }
  }

  private details(key: string): string {
    return join(this.home, `ledger-${key}.jsonl`);
  }

  private key(date: Date): string {
    return date.toISOString().slice(0, 13);
  }
}
