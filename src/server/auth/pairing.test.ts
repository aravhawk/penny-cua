import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PairingStore } from "./pairing.js";

let dir: string;
let clock: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-pair-"));
  clock = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const store = (maxAttempts?: number) => new PairingStore(join(dir, "pairing.json"), { ttlSec: 300, maxAttempts, now: () => clock });

describe("PairingStore", () => {
  it("creates XXXX-XXXX codes that work once, case/dash insensitive", () => {
    const s = store();
    const { code } = s.create(["tasks"]);
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(s.consume(code.toLowerCase().replace("-", " "))).toEqual({ scopes: ["tasks"] });
    expect(s.consume(code)).toBeUndefined();
  });

  it("expires after the TTL", () => {
    const s = store();
    const { code } = s.create();
    clock += 301_000;
    expect(s.consume(code)).toBeUndefined();
  });

  it("burns live codes after too many wrong guesses", () => {
    const s = store(3);
    const { code } = s.create();
    for (let i = 0; i < 3; i++) expect(s.consume("AAAA-AAAA")).toBeUndefined();
    expect(s.consume(code)).toBeUndefined();
  });

  it("is shared with another process through the file", () => {
    const cli = store();
    const daemon = store();
    const { code } = cli.create(["tasks", "vault:read"]);
    expect(daemon.consume(code)).toEqual({ scopes: ["tasks", "vault:read"] });
  });

  it("does not store the code in clear text", async () => {
    const { code } = store().create();
    const raw = (await import("node:fs")).readFileSync(join(dir, "pairing.json"), "utf8");
    expect(raw).not.toContain(code.replace("-", ""));
  });
});
