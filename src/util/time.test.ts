import { getEventListeners } from "node:events";
import { expect, it, vi } from "vitest";
import { sleep } from "./time.js";

it("removes each completed poll's abort listener and cancels the pending timer", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const { signal } = controller;
    for (let i = 0; i < 20; i++) {
      const poll = sleep(500, signal);
      await vi.advanceTimersByTimeAsync(500);
      await poll;
    }
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    const pending = sleep(500, signal);
    controller.abort(new Error("stopped"));
    await expect(pending).rejects.toBe(signal.reason);
    await expect(sleep(500, signal)).rejects.toBe(signal.reason);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});
