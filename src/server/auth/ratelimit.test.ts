import { describe, expect, it } from "vitest";
import { FailureLockout, SlidingWindowLimiter } from "./ratelimit.js";

describe("SlidingWindowLimiter", () => {
  it("allows up to max per window and reports Retry-After", () => {
    let t = 0;
    const l = new SlidingWindowLimiter({ windowMs: 10_000, max: 3 }, () => t);
    expect([l.hit("a"), l.hit("a"), l.hit("a")].every((d) => d.allowed)).toBe(true);
    t = 4000;
    expect(l.hit("a")).toEqual({ allowed: false, retryAfterSec: 6 });
    expect(l.hit("b").allowed).toBe(true);
    t = 10_001;
    expect(l.hit("a").allowed).toBe(true);
  });
});

describe("FailureLockout", () => {
  it("locks after maxFailures within the window and unlocks after lockMs", () => {
    let t = 0;
    const l = new FailureLockout({ maxFailures: 3, windowMs: 1000, lockMs: 5000 }, () => t);
    l.recordFailure("ip");
    l.recordFailure("ip");
    expect(l.lockedFor("ip")).toBe(0);
    l.recordFailure("ip");
    expect(l.lockedFor("ip")).toBe(5);
    t = 5001;
    expect(l.lockedFor("ip")).toBe(0);
  });

  it("forgets failures that fall outside the window", () => {
    let t = 0;
    const l = new FailureLockout({ maxFailures: 2, windowMs: 1000, lockMs: 5000 }, () => t);
    l.recordFailure("k");
    t = 2000;
    l.recordFailure("k");
    expect(l.lockedFor("k")).toBe(0);
  });

  it("reset clears state", () => {
    const l = new FailureLockout({ maxFailures: 1, windowMs: 1000, lockMs: 5000 });
    l.recordFailure("k");
    expect(l.lockedFor("k")).toBeGreaterThan(0);
    l.reset("k");
    expect(l.lockedFor("k")).toBe(0);
  });
});
