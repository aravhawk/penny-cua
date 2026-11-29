import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TokenStore, hasScope, parseScopes } from "./tokens.js";

let dir: string;
let file: string;
let clock: number;
const now = () => clock;
const DAY = 86_400_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-tokens-"));
  file = join(dir, "auth", "tokens.json");
  clock = Date.parse("2026-01-01T00:00:00Z");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const store = () => new TokenStore(file, { defaultTtlDays: 90, now });

describe("TokenStore", () => {
  it("issues 256-bit tokens and stores only a hash in a 0600 file", () => {
    const { token, info } = store().create({ name: "hark", scopes: ["tasks"] });
    expect(token).toMatch(/^pcua_[A-Za-z0-9_-]{43}$/);
    expect(info.id).toBe(token.slice(0, 13));
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(token.slice(5));
    expect(raw).toContain("hash");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("verifies valid tokens and rejects malformed, unknown and tampered ones", () => {
    const s = store();
    const { token } = s.create({ name: "a" });
    expect(s.verify(token)).toMatchObject({ ok: true, token: { name: "a", scopes: ["tasks"] } });
    expect(s.verify("nope")).toEqual({ ok: false, reason: "malformed" });
    const tampered = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
    expect(s.verify(tampered)).toMatchObject({ ok: false, reason: "unknown", prefix: token.slice(0, 13) });
    expect(s.verify("pcua_" + "x".repeat(43))).toMatchObject({ ok: false, reason: "unknown" });
  });

  it("applies the default TTL and expires tokens", () => {
    const s = store();
    const { token, info } = s.create({ name: "a" });
    expect(Date.parse(info.expiresAt ?? "") - clock).toBe(90 * DAY);
    clock += 89 * DAY;
    expect(s.verify(token).ok).toBe(true);
    clock += 2 * DAY;
    expect(s.verify(token)).toMatchObject({ ok: false, reason: "expired" });
  });

  it("supports non-expiring tokens with ttlDays 0", () => {
    const s = store();
    const { token, info } = s.create({ name: "forever", ttlDays: 0 });
    expect(info.expiresAt).toBeUndefined();
    clock += 3650 * DAY;
    expect(s.verify(token).ok).toBe(true);
  });

  it("revokes by id or name", () => {
    const s = store();
    const a = s.create({ name: "a" });
    const b = s.create({ name: "b" });
    expect(s.revoke("a")).toHaveLength(1);
    expect(s.verify(a.token)).toMatchObject({ ok: false, reason: "revoked" });
    s.revoke(b.info.id);
    expect(s.verify(b.token).ok).toBe(false);
    expect(() => s.revoke("missing")).toThrow(/not found/);
  });

  it("rotates with a grace period for the old token", () => {
    const s = store();
    const old = s.create({ name: "hark", scopes: ["tasks", "vault:read"] });
    const rotated = s.rotate("hark", { graceSec: 600 });
    expect(rotated.info.name).toBe("hark");
    expect(rotated.info.scopes).toEqual(["tasks", "vault:read"]);
    expect(s.verify(old.token).ok).toBe(true);
    expect(s.verify(rotated.token).ok).toBe(true);
    clock += 601_000;
    expect(s.verify(old.token)).toMatchObject({ ok: false, reason: "expired" });
    expect(s.verify(rotated.token).ok).toBe(true);
  });

  it("rotation with zero grace invalidates the old token immediately", () => {
    const s = store();
    const old = s.create({ name: "hark" });
    s.rotate("hark", { graceSec: 0 });
    expect(s.verify(old.token).ok).toBe(false);
  });

  it("never lists secrets", () => {
    const s = store();
    const { token } = s.create({ name: "a" });
    const listed = JSON.stringify(s.list());
    expect(listed).not.toContain(token.slice(5));
    expect(listed).not.toContain("hash");
  });

  it("records lastUsedAt and lastIp", () => {
    const s = store();
    const { token } = s.create({ name: "a" });
    s.verify(token, { ip: "203.0.113.9" });
    s.flushUsage();
    expect(store().list()[0]).toMatchObject({ lastIp: "203.0.113.9", lastUsedAt: new Date(clock).toISOString() });
  });

  it("picks up edits made by another process (the CLI) while running", () => {
    const daemon = store();
    const cli = store();
    const { token } = cli.create({ name: "from-cli" });
    expect(daemon.verify(token).ok).toBe(true);
    cli.revoke("from-cli");
    expect(daemon.verify(token)).toMatchObject({ ok: false, reason: "revoked" });
  });

  it("does not lose a concurrent CLI change when the daemon flushes usage", () => {
    const daemon = store();
    const cli = store();
    const a = daemon.create({ name: "a" });
    daemon.verify(a.token);
    const b = cli.create({ name: "b" });
    daemon.flushUsage();
    expect(daemon.list().map((t) => t.name).sort()).toEqual(["a", "b"]);
    expect(daemon.verify(b.token).ok).toBe(true);
  });

  it("refresh tokens are only valid for the refresh kind", () => {
    const s = store();
    const refresh = s.create({ name: "o", kind: "refresh" });
    expect(refresh.token).toMatch(/^pcur_/);
    expect(s.verify(refresh.token)).toMatchObject({ ok: false, reason: "wrong_kind" });
    expect(s.verify(refresh.token, { kind: "refresh" }).ok).toBe(true);
    const api = s.create({ name: "x" });
    expect(s.verify(api.token, { kind: "refresh" })).toMatchObject({ ok: false, reason: "wrong_kind" });
  });

  it("prunes long-dead tokens", () => {
    const s = store();
    s.create({ name: "old", ttlDays: 1 });
    s.create({ name: "live", ttlDays: 0 });
    clock += 40 * DAY;
    expect(s.prune(30)).toBe(1);
    expect(s.list().map((t) => t.name)).toEqual(["live"]);
  });

  it("rejects bad names", () => {
    expect(() => store().create({ name: "  " })).toThrow();
  });
});

describe("scopes", () => {
  it("admin implies everything", () => {
    expect(hasScope(["admin"], "vault:write")).toBe(true);
    expect(hasScope(["tasks"], "vault:read")).toBe(false);
  });
  it("parses and validates scope lists", () => {
    expect(parseScopes("tasks, vault:read,tasks")).toEqual(["tasks", "vault:read"]);
    expect(() => parseScopes("root")).toThrow(/unknown scope/);
    expect(() => parseScopes(" , ")).toThrow();
  });
});
