import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecretRedactor } from "../util/redact.js";
import { VaultError } from "./errors.js";
import { FAKE_TOTP_SEED, fake } from "../../tests/helpers/fake.js";
import { memoryKeychain } from "../../tests/helpers/memory-keychain.js";
import { plantLegacyCard } from "../../tests/helpers/legacy-card.js";
import { createVault, type VaultOptions } from "./vault.js";

const FAST_KDF = { opslimit: 1, memlimit: 8 * 1024 * 1024 };
const LOGIN_PW = fake("login");
const PASS = "correct horse battery";
const LOGIN = { kind: "login", label: "GitHub", site: "https://www.GitHub.com/login", fields: { username: "alice@example.com", password: "s3cr3t-P@ssw0rd!", totp: "JBSWY3DPEHPK3PXP" } } as const;

let dir: string;
let file: string;
let warnings: string[];

const open = (extra: Partial<VaultOptions> = {}) =>
  createVault({ file, kdf: FAST_KDF, env: {}, keychain: false, warn: (m) => warnings.push(m), ...extra });
interface VaultJson {
  version: number;
  protection: string;
  keyRef?: string;
  legacyField?: string;
  kdf: { salt: string; opslimit: number };
  wrappedKey: { ciphertext: string };
  records: { id: string; nonce: string; ciphertext: string }[];
}
const readVaultJson = () => JSON.parse(readFileSync(file, "utf8")) as VaultJson;
const writeVaultJson = (v: unknown) => writeFileSync(file, JSON.stringify(v, null, 2));

const flipFirstByte = (b64: string) => {
  const buf = Buffer.from(b64, "base64");
  buf[0] = (buf[0] ?? 0) ^ 0xff;
  return buf.toString("base64");
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penny-vault-"));
  file = join(dir, "vault", "vault.json");
  warnings = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof VaultError) return err.reason;
    throw err;
  }
  return "no error";
}

describe("passphrase vault", () => {
  it("round-trips secrets across instances and normalises the site", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    const preview = await v.add(LOGIN);
    expect(preview.site).toBe("github.com");
    expect(preview.id).toMatch(/^sec_/);

    const again = open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });
    expect(again.unlocked).toBe(false);
    expect(await again.getField(preview.id, "password")).toBe("s3cr3t-P@ssw0rd!");
    expect(again.unlocked).toBe(true);
    expect((await again.list()).map((p) => p.label)).toEqual(["GitHub"]);
  });

  it("never exposes secret values in previews or on disk", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    const p = await v.add(LOGIN);
    const text = JSON.stringify(p);
    expect(text).not.toContain("s3cr3t");
    expect(text).not.toContain("JBSWY3DPEHPK3PXP");
    expect(p.fields).toEqual(["username", "password", "totp"]);
    expect(p.hints).toEqual({ username: "a***@example.com" });
    const raw = readFileSync(file, "utf8");
    for (const needle of ["s3cr3t", "alice", "github.com", "GitHub", "JBSWY3DPEHPK3PXP"]) expect(raw).not.toContain(needle);
  });

  it("rejects a wrong passphrase without unlocking", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    v.lock();
    expect(await reasonOf(v.unlock({ passphrase: "wrong passphrase" }))).toBe("bad_credentials");
    expect(v.unlocked).toBe(false);
    await v.unlock({ passphrase: PASS });
    expect(v.unlocked).toBe(true);
  });

  it("reports locked when no credential source exists, and prompts when allowed", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    const locked = open();
    expect(await reasonOf(locked.list())).toBe("locked");
    const prompted = open({ promptPassphrase: async () => PASS });
    expect(await prompted.list()).toEqual([]);
  });

  it("reads the passphrase from PENNY_CUA_VAULT_PASSPHRASE_FILE", async () => {
    await open().init({ type: "passphrase", passphrase: PASS });
    const pf = join(dir, "pass.txt");
    writeFileSync(pf, PASS + "\n");
    const v = open({ env: { PENNY_CUA_VAULT_PASSPHRASE_FILE: pf } });
    await v.unlock();
    expect(v.unlocked).toBe(true);
    expect(await reasonOf(open({ env: { PENNY_CUA_VAULT_PASSPHRASE_FILE: join(dir, "nope") } }).unlock())).toBe("bad_credentials");
  });

  it("enforces a minimum passphrase length and refuses to re-init", async () => {
    const v = open();
    await expect(v.init({ type: "passphrase", passphrase: "short" })).rejects.toThrow(/at least/);
    await v.init({ type: "passphrase", passphrase: PASS });
    expect(await reasonOf(v.init({ type: "passphrase", passphrase: PASS }))).toBe("already_initialized");
  });

  it("lock() drops the key and the next operation re-unlocks", async () => {
    const v = open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });
    await v.init({ type: "passphrase", passphrase: PASS });
    const p = await v.add(LOGIN);
    v.lock();
    expect(v.unlocked).toBe(false);
    expect(await v.getField(p.id, "username")).toBe("alice@example.com");
    expect(v.unlocked).toBe(true);
  });

  it("writes 0600 files, a rolling backup and no temp leftovers", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    await v.add(LOGIN);
    await v.add({ kind: "note", label: "n", fields: { text: "hello world" } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file + ".bak").mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file + ".bak", "utf8")).records).toHaveLength(1);
    expect(readdirSync(join(dir, "vault")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("tightens a world-readable vault file and warns", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    chmodSync(file, 0o644);
    const again = open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });
    await again.list();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(warnings.join()).toMatch(/accessible by other users/);
  });
});

describe("records", () => {
  let v: ReturnType<typeof open>;
  beforeEach(async () => {
    v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
  });

  it("validates kinds, fields and required values", async () => {
    await expect(v.add({ kind: "login", label: "x", fields: { username: "u" } })).rejects.toThrow(/needs password or totp/);
    await expect(v.add({ kind: "login", label: "x", fields: { password: "p", bogus: "1" } })).rejects.toThrow(/not valid for kind login/);
    await expect(v.add({ kind: "note", label: " ", fields: { text: "x" } })).rejects.toThrow(/Label/);
    await expect(v.add({ kind: "totp", label: "t", fields: { seed: "not base32 !!" } })).rejects.toThrow(/base32/);
    await expect(v.add({ kind: "generic", label: "g", fields: {} })).rejects.toThrow(/at least one/);
    const g = await v.add({ kind: "generic", label: "g", fields: { anything: "value-123" } });
    expect(await v.getField(g.id, "anything")).toBe("value-123");
  });

  it("refuses to store a card", async () => {
    await expect(v.add({ kind: "card" as never, label: "Visa", fields: { number: "4242424242424242" } })).rejects.toThrow(/does not store card numbers.*Link/);
    expect(await reasonOf(v.add({ kind: "card" as never, label: "Visa", fields: { number: "4242424242424242" } }))).toBe("cards_not_stored");
    expect(await v.list()).toEqual([]);
  });

  it("keeps a card saved by an older version listable and deletable, but never reveals it", async () => {
    const id = await plantLegacyCard(v, { number: "4242424242424242", cvc: "123" });
    const [preview] = await v.list();
    expect(preview).toMatchObject({ id, kind: "card", label: "Visa" });
    expect(JSON.stringify(preview)).not.toMatch(/4242424242424242|"123"/);
    expect(await reasonOf(v.getField(id, "number"))).toBe("cards_not_stored");
    expect(await reasonOf(v.totp(id))).toBe("cards_not_stored");
    expect(await reasonOf(v.update(id, { label: "Renamed" }))).toBe("cards_not_stored");
    expect(await v.remove(id)).toBe(true);
    expect(await v.list()).toEqual([]);
  });

  it("skips cards when importing a backup and says how many", async () => {
    await plantLegacyCard(v, { number: "4242424242424242" });
    await v.add(LOGIN);
    const bundle = await v.exportEncrypted(PASS);
    const other = open({ file: join(dir, "other.json") });
    await other.init({ type: "passphrase", passphrase: PASS });
    const res = await other.importEncrypted(bundle, PASS);
    expect(res).toMatchObject({ added: 1, cards: 1 });
    expect((await other.list()).map((p) => p.kind)).toEqual(["login"]);
  });

  it("filters by site (parent domains), kind and query", async () => {
    await v.add(LOGIN);
    await v.add({ kind: "login", label: "Other", site: "example.org", fields: { password: LOGIN_PW } });
    await v.add({ kind: "api_key", label: "Stripe key", site: "stripe.com", fields: { key: "sk_live_abcdefgh" }, tags: ["billing"] });
    expect((await v.list({ site: "gist.github.com" })).map((p) => p.label)).toEqual(["GitHub"]);
    expect((await v.list({ site: "notgithub.com" })).length).toBe(0);
    expect((await v.list({ kind: "api_key" })).map((p) => p.label)).toEqual(["Stripe key"]);
    expect((await v.list({ query: "BILL" })).map((p) => p.label)).toEqual(["Stripe key"]);
  });

  it("updates fields (empty string removes), keeps createdAt and bumps updatedAt", async () => {
    let t = 1_000;
    const clocked = open({ now: () => new Date((t += 1000)), env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });
    const p = await clocked.add(LOGIN);
    const next = await clocked.update(p.id, { label: "GitHub (work)", fields: { password: "new-password-1", totp: "" } });
    expect(next.label).toBe("GitHub (work)");
    expect(next.fields).toEqual(["username", "password"]);
    expect(next.createdAt).toBe(p.createdAt);
    expect(next.updatedAt > p.updatedAt).toBe(true);
    expect(await clocked.getField(p.id, "password")).toBe("new-password-1");
    await expect(clocked.update("sec_missing", { label: "x" })).rejects.toThrow(/not found/);
  });

  it("removes secrets and reports missing ones", async () => {
    const p = await v.add(LOGIN);
    expect(await v.remove(p.id)).toBe(true);
    expect(await v.remove(p.id)).toBe(false);
    expect(await v.preview(p.id)).toBeUndefined();
    expect(await reasonOf(v.getField(p.id, "password"))).toBe("not_found");
  });

  it("does not rewrite the file (or rotate vault.json.bak) when removing a missing id", async () => {
    await v.add(LOGIN);
    await v.add({ kind: "note", label: "n", fields: { text: "note-text" } });
    const current = readFileSync(file, "utf8");
    const backup = readFileSync(`${file}.bak`, "utf8");
    expect(await v.remove("sec_missing")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(current);
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(backup);
  });

  it("refuses unknown fields on getField", async () => {
    const p = await v.add(LOGIN);
    expect(await reasonOf(v.getField(p.id, "cvc"))).toBe("not_found");
  });

  it("generates TOTP codes for login and totp secrets", async () => {
    const fixed = open({ now: () => new Date(59_000), env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });
    const login = await fixed.add({ kind: "login", label: "L", fields: { password: LOGIN_PW, totp: FAKE_TOTP_SEED } });
    const seed = await fixed.add({ kind: "totp", label: "T", fields: { seed: "otpauth://totp/x?secret=" + FAKE_TOTP_SEED + "&digits=8" } });
    expect(await fixed.totp(login.id)).toEqual({ code: "287082", expiresInSec: 1 });
    expect((await fixed.totp(seed.id)).code).toBe("94287082");
    const nope = await fixed.add({ kind: "note", label: "N", fields: { text: "no totp here" } });
    expect(await reasonOf(fixed.totp(nope.id))).toBe("not_found");
  });

  it("generates passwords and passphrases through the Vault interface", () => {
    expect(v.generate()).toHaveLength(24);
    expect(v.generate({ length: 12, symbols: false })).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(v.generate({ passphrase: true, length: 5 }).split("-")).toHaveLength(6);
  });

  it("serialises concurrent writers without losing records", async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => v.add({ kind: "note", label: `n${i}`, fields: { text: `text-${i}-padding` } })));
    expect(await v.list()).toHaveLength(8);
    const second = open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });
    await Promise.all([v.add({ kind: "note", label: "a", fields: { text: "aaaa" } }), second.add({ kind: "note", label: "b", fields: { text: "bbbb" } })]);
    expect((await open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } }).list()).length).toBe(10);
  });
});

describe("redaction wiring", () => {
  it("registers existing and future sensitive values, but not public fields", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    await v.add({ kind: "login", label: "A", fields: { username: "alice-the-user", password: "first-password-1", url: "https://example.com/login" } });
    const r = new SecretRedactor();
    await v.registerRedactions(r);
    expect(r.redact("pw first-password-1 user alice-the-user at https://example.com/login")).toBe("pw [REDACTED] user [REDACTED] at https://example.com/login");
    await v.add({ kind: "api_key", label: "K", fields: { key: "sk_test_later_added" } });
    expect(r.redact("key=sk_test_later_added")).toBe("key=[REDACTED]");
    const p = (await v.list({ query: "A" }))[0]!;
    await v.update(p.id, { fields: { password: "rotated-password-2" } });
    expect(r.redact("rotated-password-2")).toBe("[REDACTED]");
  });
});

describe("tamper and corruption detection", () => {
  let id: string;
  beforeEach(async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    id = (await v.add(LOGIN)).id;
    await v.add({ kind: "note", label: "second", fields: { text: "another secret" } });
  });
  const reopen = () => open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } });

  it("detects a modified record ciphertext", async () => {
    const f = readVaultJson();
    const first = f.records[0]!;
    first.ciphertext = flipFirstByte(first.ciphertext);
    writeVaultJson(f);
    expect(await reasonOf(reopen().unlock())).toBe("corrupt");
  });

  it("detects records swapped between ids (record id is associated data)", async () => {
    const f = readVaultJson();
    const [a, b] = f.records as { id: string; nonce: string; ciphertext: string }[];
    [a!.nonce, b!.nonce] = [b!.nonce, a!.nonce];
    [a!.ciphertext, b!.ciphertext] = [b!.ciphertext, a!.ciphertext];
    writeVaultJson(f);
    expect(await reasonOf(reopen().unlock())).toBe("corrupt");
  });

  it("detects deleted records via the manifest", async () => {
    const f = readVaultJson();
    f.records.pop();
    writeVaultJson(f);
    expect(await reasonOf(reopen().unlock())).toBe("corrupt");
  });

  it("detects a record rolled back to an older version", async () => {
    const old = readVaultJson();
    const v = reopen();
    await v.update(id, { label: "GitHub v2" });
    const f = readVaultJson();
    f.records = f.records.map((r) => (r.id === id ? old.records.find((o) => o.id === id)! : r));
    writeVaultJson(f);
    expect(await reasonOf(reopen().unlock())).toBe("corrupt");
  });

  it("detects a tampered header (KDF parameters are authenticated)", async () => {
    const f = readVaultJson();
    f.kdf.opslimit = 2;
    writeVaultJson(f);
    expect(await reasonOf(reopen().unlock())).toBe("bad_credentials");
    const g = readVaultJson();
    g.kdf.opslimit = 1;
    g.protection = "keyfile";
    g.keyRef = "abcdefgh12";
    writeVaultJson(g);
    expect(await reasonOf(reopen().unlock())).toBe("bad_credentials");
  });

  it("detects a modified wrapped key", async () => {
    const f = readVaultJson();
    f.wrappedKey.ciphertext = flipFirstByte(f.wrappedKey.ciphertext);
    writeVaultJson(f);
    expect(await reasonOf(reopen().unlock())).toBe("bad_credentials");
  });

  it("reports malformed JSON and structure as corrupt, and missing files as not initialised", async () => {
    writeFileSync(file, "{ not json");
    expect(await reasonOf(reopen().unlock())).toBe("corrupt");
    writeVaultJson({ version: 1, protection: "passphrase" });
    expect(await reasonOf(reopen().unlock())).toBe("corrupt");
    rmSync(file);
    expect(await reasonOf(reopen().unlock())).toBe("not_initialized");
  });

  it("refuses vaults written by a newer penny-cua", async () => {
    const f = readVaultJson();
    f.version = 99;
    writeVaultJson(f);
    expect(await reasonOf(reopen().unlock())).toBe("unsupported_version");
  });

  it("can recover from the backup written before the last change", async () => {
    const v = reopen();
    await v.add({ kind: "note", label: "third", fields: { text: "third secret" } });
    writeFileSync(file, "garbage");
    writeFileSync(file, readFileSync(file + ".bak"));
    expect((await reopen().list()).length).toBe(2);
  });
});

describe("format migration", () => {
  it("upgrades older files with registered migrations and persists the new version on next write", async () => {
    await open().init({ type: "passphrase", passphrase: PASS });
    const f = readVaultJson();
    f.version = 0;
    f.legacyField = "dropped by migration";
    writeVaultJson(f);
    const migrations = { 0: ({ legacyField: _legacy, ...rest }: Record<string, unknown>) => rest };
    const v = open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS }, migrations });
    await v.add({ kind: "note", label: "n", fields: { text: "after migration" } });
    expect(readVaultJson().version).toBe(1);
    expect(readVaultJson().legacyField).toBeUndefined();
  });

  it("fails clearly when a migration step is missing", async () => {
    await open().init({ type: "passphrase", passphrase: PASS });
    const f = readVaultJson();
    f.version = 0;
    writeVaultJson(f);
    expect(await reasonOf(open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } }).unlock())).toBe("unsupported_version");
  });
});

describe("keychain protection", () => {
  it("stores a random master key in the keychain and never in the file", async () => {
    const kc = memoryKeychain();
    const v = open({ keychain: kc });
    await v.init({ type: "keychain" });
    const p = await v.add(LOGIN);
    expect(kc.entries.size).toBe(1);
    const [account, key] = [...kc.entries][0]!;
    expect(account).toMatch(/^vault-[a-z0-9]{16}$/);
    expect(readFileSync(file, "utf8")).not.toContain(key);
    const again = open({ keychain: kc });
    expect(await again.getField(p.id, "password")).toBe("s3cr3t-P@ssw0rd!");
  });

  it("explains a vault copied to a machine without its key", async () => {
    await open({ keychain: memoryKeychain() }).init({ type: "keychain" });
    expect(await reasonOf(open({ keychain: memoryKeychain() }).unlock())).toBe("bad_credentials");
    expect(await reasonOf(open({ keychain: false }).unlock())).toBe("keychain_unavailable");
  });

  it("refuses to init when no keychain is available", async () => {
    expect(await reasonOf(open({ keychain: false }).init({ type: "keychain" }))).toBe("keychain_unavailable");
  });
});

describe("key file protection", () => {
  it("works, warns loudly and keeps the key file 0600", async () => {
    const v = open();
    await v.init({ type: "keyfile" });
    const p = await v.add(LOGIN);
    expect(warnings.join()).toMatch(/WARNING: the vault key is stored in a plain file/);
    const keyFiles = readdirSync(join(dir, "vault")).filter((f) => f.endsWith(".key"));
    expect(keyFiles).toHaveLength(1);
    expect(statSync(join(dir, "vault", keyFiles[0]!)).mode & 0o777).toBe(0o600);
    expect(await open().getField(p.id, "password")).toBe("s3cr3t-P@ssw0rd!");
    rmSync(join(dir, "vault", keyFiles[0]!));
    expect(await reasonOf(open().unlock())).toBe("bad_credentials");
  });
});

describe("changing protection (vault passwd)", () => {
  it("rotates the passphrase: old fails, new works, records untouched", async () => {
    const v = open();
    await v.init({ type: "passphrase", passphrase: PASS });
    const p = await v.add(LOGIN);
    const before = readVaultJson();
    await v.changeProtection({ type: "passphrase", passphrase: "brand new passphrase" });
    const after = readVaultJson();
    expect(after.kdf.salt).not.toBe(before.kdf.salt);
    expect(after.records[0]?.ciphertext).toBe(before.records[0]?.ciphertext);
    expect(await reasonOf(open().unlock({ passphrase: PASS }))).toBe("bad_credentials");
    expect(await open().getField(p.id, "password").catch(() => "locked")).toBe("locked");
    const fresh = open({ env: { PENNY_CUA_VAULT_PASSPHRASE: "brand new passphrase" } });
    expect(await fresh.getField(p.id, "password")).toBe("s3cr3t-P@ssw0rd!");
  });

  it("switches passphrase -> keychain -> keyfile -> passphrase, cleaning up old keys", async () => {
    const kc = memoryKeychain();
    const v = open({ keychain: kc });
    await v.init({ type: "passphrase", passphrase: PASS });
    const p = await v.add(LOGIN);

    await v.changeProtection({ type: "keychain" });
    expect(kc.entries.size).toBe(1);
    expect(await open({ keychain: kc }).getField(p.id, "username")).toBe("alice@example.com");

    await v.changeProtection({ type: "keyfile" });
    expect(kc.entries.size).toBe(0);
    expect(readdirSync(join(dir, "vault")).filter((f) => f.endsWith(".key"))).toHaveLength(1);
    expect(await open({ keychain: kc }).getField(p.id, "username")).toBe("alice@example.com");

    await v.changeProtection({ type: "passphrase", passphrase: "another good passphrase" });
    expect(readdirSync(join(dir, "vault")).filter((f) => f.endsWith(".key"))).toHaveLength(0);
    expect(await open({ env: { PENNY_CUA_VAULT_PASSPHRASE: "another good passphrase" } }).getField(p.id, "username")).toBe("alice@example.com");
  });

  it("does not leave a new key behind when the change fails", async () => {
    const kc = memoryKeychain();
    const v = open({ keychain: kc });
    await v.init({ type: "passphrase", passphrase: PASS });
    await expect(v.changeProtection({ type: "passphrase", passphrase: "short" })).rejects.toThrow();
    expect(kc.entries.size).toBe(0);
    expect(await open({ env: { PENNY_CUA_VAULT_PASSPHRASE: PASS } }).list()).toEqual([]);
  });
});

describe("export and import", () => {
  it("round-trips through an encrypted export into a fresh vault", async () => {
    const a = open();
    await a.init({ type: "passphrase", passphrase: PASS });
    const p = await a.add(LOGIN);
    const exported = await a.exportEncrypted("export passphrase 1");
    for (const needle of ["s3cr3t", "alice", "GitHub", "github.com"]) expect(exported).not.toContain(needle);

    const other = join(dir, "other", "vault.json");
    const b = createVault({ file: other, kdf: FAST_KDF, env: {}, keychain: false });
    await b.init({ type: "keyfile" });
    expect(await b.importEncrypted(exported, "export passphrase 1")).toEqual({ added: 1, replaced: 0, skipped: 0, cards: 0 });
    expect(await b.getField(p.id, "password")).toBe("s3cr3t-P@ssw0rd!");
    expect((await b.preview(p.id))?.createdAt).toBe(p.createdAt);
  });

  it("skips existing ids unless overwrite is set", async () => {
    const a = open();
    await a.init({ type: "passphrase", passphrase: PASS });
    const p = await a.add(LOGIN);
    const exported = await a.exportEncrypted("export passphrase 1");
    await a.update(p.id, { fields: { password: "changed-password-9" } });
    expect(await a.importEncrypted(exported, "export passphrase 1")).toEqual({ added: 0, replaced: 0, skipped: 1, cards: 0 });
    expect(await a.getField(p.id, "password")).toBe("changed-password-9");
    expect(await a.importEncrypted(exported, "export passphrase 1", { overwrite: true })).toEqual({ added: 0, replaced: 1, skipped: 0, cards: 0 });
    expect(await a.getField(p.id, "password")).toBe("s3cr3t-P@ssw0rd!");
  });

  it("rejects wrong passphrase, tampering and non-export files", async () => {
    const a = open();
    await a.init({ type: "passphrase", passphrase: PASS });
    await a.add(LOGIN);
    const exported = await a.exportEncrypted("export passphrase 1");
    expect(await reasonOf(a.importEncrypted(exported, "wrong export pass"))).toBe("bad_credentials");
    const parsed = JSON.parse(exported);
    const original = parsed.ciphertext;
    parsed.ciphertext = flipFirstByte(original);
    expect(Buffer.from(parsed.ciphertext, "base64")).not.toEqual(Buffer.from(original, "base64"));
    expect(await reasonOf(a.importEncrypted(JSON.stringify(parsed), "export passphrase 1"))).toBe("bad_credentials");
    expect(await reasonOf(a.importEncrypted("{}", "export passphrase 1"))).toBe("invalid_input");
    expect(existsSync(file)).toBe(true);
  });
});

describe("info", () => {
  it("describes an uninitialised and an initialised vault without unlocking", async () => {
    const v = open();
    expect(await v.info()).toEqual({ initialized: false });
    await v.init({ type: "passphrase", passphrase: PASS });
    await v.add(LOGIN);
    const fresh = open();
    expect(await fresh.info()).toMatchObject({ initialized: true, protection: "passphrase", records: 1 });
    expect(fresh.unlocked).toBe(false);
  });
});
