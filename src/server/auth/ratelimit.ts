const MAX_KEYS = 10_000;

function prune<V>(map: Map<string, V>, isStale: (v: V) => boolean): void {
  if (map.size < MAX_KEYS) return;
  for (const [k, v] of map) if (isStale(v)) map.delete(k);
  while (map.size >= MAX_KEYS) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

export interface RateDecision {
  allowed: boolean;
  /** Seconds until a slot frees up (0 when allowed). */
  retryAfterSec: number;
}

/** Sliding-window-log rate limiter keyed by an arbitrary string (IP, token id). */
export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly opts: { windowMs: number; max: number },
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): RateDecision {
    const t = this.now();
    const cutoff = t - this.opts.windowMs;
    const log = (this.hits.get(key) ?? []).filter((x) => x > cutoff);
    if (log.length >= this.opts.max) {
      this.hits.set(key, log);
      const first = log[0] ?? t;
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((first + this.opts.windowMs - t) / 1000)) };
    }
    log.push(t);
    prune(this.hits, (v) => (v[v.length - 1] ?? 0) <= cutoff);
    this.hits.set(key, log);
    return { allowed: true, retryAfterSec: 0 };
  }
}

interface FailureState {
  failures: number[];
  lockedUntil: number;
}

/** Counts failed authentications per key and locks the key out once the threshold is crossed. */
export class FailureLockout {
  private state = new Map<string, FailureState>();

  constructor(
    private readonly opts: { maxFailures: number; windowMs: number; lockMs: number },
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds the key remains locked, or 0 when it is free to try. */
  lockedFor(key: string): number {
    const s = this.state.get(key);
    if (!s) return 0;
    const remaining = s.lockedUntil - this.now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  recordFailure(key: string): void {
    const t = this.now();
    const s = this.state.get(key) ?? { failures: [], lockedUntil: 0 };
    s.failures = s.failures.filter((x) => x > t - this.opts.windowMs);
    s.failures.push(t);
    if (s.failures.length >= this.opts.maxFailures) {
      s.lockedUntil = t + this.opts.lockMs;
      s.failures = [];
    }
    prune(this.state, (v) => v.lockedUntil <= t && (v.failures[v.failures.length - 1] ?? 0) <= t - this.opts.windowMs);
    this.state.set(key, s);
  }

  reset(key: string): void {
    this.state.delete(key);
  }
}
