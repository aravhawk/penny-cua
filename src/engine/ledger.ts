import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "../util/fs.js";

const HOURS = 24;

/**
 * Rolling 24 h spend ledger shared by all tasks. Spend is bucketed per UTC hour so the
 * daily cap is a true sliding window; the small JSON file survives restarts.
 */
export class SpendLedger {
  private readonly file: string;
  private buckets: Record<string, number>;

  constructor(
    home: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = join(home, "ledger.json");
    this.buckets = readJsonFile<{ buckets: Record<string, number> }>(this.file, { buckets: {} }).buckets;
  }

  add(usd: number): void {
    if (!(usd > 0)) return;
    const key = this.key(this.now());
    this.buckets[key] = (this.buckets[key] ?? 0) + usd;
    this.prune();
    writeJsonFile(this.file, { buckets: this.buckets });
  }

  /** Total spend in the last 24 hours (current hour bucket included). */
  dailyTotal(): number {
    const cutoff = this.key(new Date(this.now().getTime() - (HOURS - 1) * 3_600_000));
    let total = 0;
    for (const [key, usd] of Object.entries(this.buckets)) if (key >= cutoff) total += usd;
    return total;
  }

  private prune(): void {
    const cutoff = this.key(new Date(this.now().getTime() - 48 * 3_600_000));
    for (const key of Object.keys(this.buckets)) if (key < cutoff) delete this.buckets[key];
  }

  private key(date: Date): string {
    return date.toISOString().slice(0, 13);
  }
}
