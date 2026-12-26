import { describe, expect, it } from "vitest";
import { isBarren, isFinalSubmit, nameOfRef, StuckTracker, taskNeedsVision } from "./triggers.js";

describe("taskNeedsVision", () => {
  it("fires on wording that points at something the accessibility tree cannot show", () => {
    for (const text of ["Pick seat 14C on the seat map", "Read the revenue chart", "Click the red colour swatch", "Draw on the canvas", "Solve the captcha", "Which image shows a dog?"]) expect(taskNeedsVision(text), text).toBe(true);
  });
  it("stays quiet for ordinary tasks", () => {
    for (const text of ["Open news.ycombinator.com and return the top 3 titles as JSON", "Fill in the signup form", "Find the cheapest flight"]) expect(taskNeedsVision(text), text).toBe(false);
  });
});

describe("isBarren", () => {
  it("is true for an empty snapshot and for unlabelled clickable divs", () => {
    expect(isBarren("")).toBe(true);
    expect(isBarren('- generic [ref=e1] hint="id:seat0" clickable [cursor:pointer, onclick]\n- generic [ref=e2] clickable [onclick]')).toBe(true);
  });
  it("is false once something can be picked by name", () => {
    expect(isBarren('- heading "Sign up" [level=1, ref=e1]\n- textbox "Email" [ref=e2]')).toBe(false);
    expect(isBarren('- generic "Continue" [ref=e7] clickable [onclick]')).toBe(false);
    expect(isBarren('- button "Next" [ref=e1]')).toBe(false);
  });
});

describe("final submit", () => {
  const snapshot = '- textbox "Email" [ref=e1]\n- button "Place order" [ref=e2]';
  it("finds the name behind a ref and recognises submit-like names", () => {
    expect(nameOfRef(snapshot, "@e2")).toBe("Place order");
    expect(nameOfRef(snapshot, "e1")).toBe("Email");
    expect(nameOfRef(snapshot, "@e9")).toBeUndefined();
    expect(["Place order", "Submit", "Pay now", "Confirm booking", "Sign up"].every(isFinalSubmit)).toBe(true);
    expect(["Next", "Cancel", "Email", undefined].some(isFinalSubmit)).toBe(false);
  });
});

describe("StuckTracker", () => {
  const ok = { isError: false, text: "ok" };
  const missing = { isError: true, text: "not_found: no element @e9" };

  it("flags the same action three times on an unchanged page", () => {
    const t = new StuckTracker();
    expect(t.record("click @e1", "p1", ok)).toBeUndefined();
    expect(t.record("click @e1", "p1", ok)).toBeUndefined();
    expect(t.record("click @e1", "p1", ok)).toBe("repeat");
  });
  it("does not flag the same click on a page that keeps changing", () => {
    const t = new StuckTracker();
    for (const page of ["p1", "p2", "p3", "p4"]) expect(t.record("click @e1", page, ok)).toBeUndefined();
  });
  it("flags two element errors in a row, and a success clears them", () => {
    const t = new StuckTracker();
    expect(t.record("click @e9", "p", missing)).toBeUndefined();
    expect(t.record("click @e8", "p", missing)).toBe("ref_error");
    const u = new StuckTracker();
    u.record("click @e9", "p", missing);
    u.record("click @e1", "p", ok);
    expect(u.record("click @e8", "p", missing)).toBeUndefined();
  });
});

describe("nameOfRef with a CSS selector", () => {
  it("treats the selector as literal text instead of a pattern", () => {
    const snapshot = '- button "Place order" [ref=e2]\n- link "a.b" [ref=e1x]';
    expect(nameOfRef(snapshot, '[data-testid="submit-button"]')).toBeUndefined();
    expect(nameOfRef(snapshot, "[data-test=buy-btn]")).toBeUndefined();
    expect(nameOfRef(snapshot, "(")).toBeUndefined();
    expect(nameOfRef(snapshot, "e.")).toBeUndefined();
    expect(nameOfRef(snapshot, "@e2")).toBe("Place order");
  });
});

it("does not treat element errors separated by a different failure as consecutive", () => {
  const t = new StuckTracker();
  const missing = { isError: true, text: "unknown ref" };
  t.record("click @e1", "page", missing);
  t.record("press Enter", "page", { isError: true, text: "navigation timed out" });
  expect(t.record("click @e2", "page", missing)).toBeUndefined();
});
