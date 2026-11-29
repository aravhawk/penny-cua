import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog, describeText } from "./audit.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-audit-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("AuditLog", () => {
  it("appends JSONL records with a timestamp and 0600 permissions", () => {
    const file = join(dir, "a", "audit.log");
    const log = new AuditLog(file);
    log.record({ client: "hark", action: "start_task", outcome: "ok", taskId: "task_1", requestId: "req_1", ip: "1.2.3.4" });
    log.record({ client: "hark", action: "get_task", outcome: "error" });
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ client: "hark", action: "start_task", taskId: "task_1", outcome: "ok" });
    expect(Date.parse(JSON.parse(lines[0] ?? "").ts)).not.toBeNaN();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(log.tail(1)).toHaveLength(1);
    expect(log.tail(10)).toHaveLength(2);
  });

  it("fingerprints text instead of storing it", () => {
    const d = describeText("buy me a pony with password hunter2");
    expect(d).toMatch(/^sha256:[0-9a-f]{12} len:35$/);
    expect(d).not.toContain("pony");
  });

  it("truncates detail and rotates by size", () => {
    const file = join(dir, "audit.log");
    const log = new AuditLog(file, { maxBytes: 300, keep: 2 });
    for (let i = 0; i < 20; i++) log.record({ client: "c", action: "x", outcome: "ok", detail: "d".repeat(500) });
    const files = readdirSync(dir).sort();
    expect(files).toEqual(["audit.log", "audit.log.1", "audit.log.2"]);
    expect(JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "").detail).toHaveLength(200);
  });

  it("tail returns [] when no log exists", () => {
    expect(new AuditLog(join(dir, "none.log")).tail(5)).toEqual([]);
  });
});
