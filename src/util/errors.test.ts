import { describe, expect, it } from "vitest";
import { PennyError, explainError } from "./errors.js";

describe("explainError", () => {
  it("passes through the hint of a PennyError", () => {
    expect(explainError(new PennyError("no browser", "browser_unavailable", 503, "install chromium"))).toEqual({ message: "no browser", fix: "install chromium" });
    expect(explainError(new PennyError("plain"))).toEqual({ message: "plain" });
  });
  it("explains the failures people actually hit", () => {
    const inUse = Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:8787"), { code: "EADDRINUSE" });
    expect(explainError(inUse).fix).toContain("service status");
    const missing = Object.assign(new Error("spawn cmd ENOENT"), { code: "ENOENT" });
    expect(explainError(missing)).toMatchObject({ message: "could not start cmd: it is not installed or not on PATH", fix: expect.stringContaining("doctor") as string });
    expect(explainError("boom")).toEqual({ message: "boom" });
  });
});
