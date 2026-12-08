import { describe, expect, it } from "vitest";
import { updateIntervalMs } from "./auto.js";

describe("updateIntervalMs", () => {
  it("is the configured number of hours", () => {
    expect(updateIntervalMs(1)).toBe(3_600_000);
    expect(updateIntervalMs(24)).toBe(86_400_000);
  });

  it("never exceeds what a timer can hold, so a long interval does not become a 1 ms loop", () => {
    expect(updateIntervalMs(720)).toBe(2_147_483_647);
    expect(updateIntervalMs(596)).toBe(596 * 3_600_000);
  });
});
