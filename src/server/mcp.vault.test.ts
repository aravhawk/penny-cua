import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_TOTP_SEED, fake } from "../../tests/helpers/fake.js";
import { makeTestContext, textOf as toolText, type TestContext } from "../../tests/helpers/identity.js";
import { plantLegacyCard } from "../../tests/helpers/legacy-card.js";
import { FakeEngine } from "../../tests/server/harness.js";
import { register as registerVaultCli, type CliIO } from "../cli/commands/vault.js";
import { configSchema } from "../config/schema.js";
import { paths } from "../config/paths.js";
import { createIdentityTools } from "../identity/tools.js";
import type { Vault } from "../types.js";
import { createLogger } from "../util/logger.js";
import { SecretRedactor } from "../util/redact.js";
import { LazyVault } from "../vault/lazy.js";
import { createVault, type FileVault } from "../vault/vault.js";
import { AuditLog } from "./auth/audit.js";
import type { Scope } from "./auth/tokens.js";
import { createMcpServer } from "./mcp.js";

/**
 * The MCP vault tools against a real encrypted FileVault: create, update/overwrite, list, show, delete,
 * validation, locking, and interoperability with fill_secret and the CLI. Every response, log line and
 * audit record is collected, and each test ends by checking that no known plaintext appears in them.
 */

const FAST_KDF = { opslimit: 1, memlimit: 8 * 1024 * 1024 };
const PASSWORD = fake("mcp-password");
const NEW_PASSWORD = fake("mcp-rotated-password");
const USERNAME = "alice@example.com";
const API_KEY = fake("sk-live-key");
const NOTE = fake("recovery-codes-note");
const SEED = FAKE_TOTP_SEED;
const SECRETS = [PASSWORD, NEW_PASSWORD, USERNAME, API_KEY, NOTE, SEED];

interface ErrorBody {
  error: { code: string; message: string };
}
interface Preview {
  id: string;
  kind: string;
  label: string;
  site?: string;
  fields: string[];
  hints: Record<string, string>;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

let dir: string;
let vaultFile: string;
let vault: FileVault;
let redactor: SecretRedactor;
let logs: string[];
let audit: AuditLog;
let auditFile: string;
let seen: string[];
let closers: Array<() => Promise<void>>;
/** Values that must never appear anywhere observable; tests add generated ones. */
let mustHide: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "penny-mcp-vault-"));
  vaultFile = join(dir, "vault", "vault.json");
  vault = createVault({ file: vaultFile, kdf: FAST_KDF, env: {}, keychain: false, warn: () => undefined });
  await vault.init({ type: "keyfile" });
  redactor = new SecretRedactor();
  logs = [];
  auditFile = join(dir, "audit.log");
  audit = new AuditLog(auditFile);
  seen = [];
  closers = [];
  mustHide = [...SECRETS];
});

afterEach(async () => {
  for (const close of closers) await close();
  const observed = [...seen, ...logs, readFileSafe(auditFile)].join("\n");
  for (const secret of mustHide) expect(observed, "a secret value leaked into a response, log or audit record").not.toContain(secret);
  rmSync(dir, { recursive: true, force: true });
});

function readFileSafe(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

interface Session {
  names(): Promise<string[]>;
  call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }>;
  ok<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T>;
  fail(name: string, args: Record<string, unknown>): Promise<ErrorBody["error"]>;
}

async function connect(opts: { scopes?: Scope[]; vault?: Vault; withRedactor?: SecretRedactor | false } = {}): Promise<Session> {
  const r = opts.withRedactor === false ? undefined : (opts.withRedactor ?? redactor);
  const logger = createLogger({ level: "debug", ...(r ? { redactor: r } : {}), sink: (line) => void logs.push(line) });
  const server = createMcpServer({
    engine: new FakeEngine(),
    vault: opts.vault ?? vault,
    ...(r ? { redactor: r } : {}),
    audit,
    logger,
    principal: { id: "tok_test", name: "manager", scopes: opts.scopes ?? ["vault:read", "vault:write"] },
    requestId: "req_test",
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "vault-test", version: "1" });
  await client.connect(b);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const content = (res.content as Array<{ type: string; text?: string }>) ?? [];
    const text = content.map((c) => c.text ?? "").join("\n");
    seen.push(JSON.stringify(res));
    return { isError: Boolean(res.isError), text };
  };
  return {
    names: async () => (await client.listTools()).tools.map((t) => t.name).sort(),
    call,
    async ok<T>(name: string, args: Record<string, unknown>) {
      const res = await call(name, args);
      expect(res.isError, `${name} failed: ${res.text}`).toBe(false);
      return JSON.parse(res.text) as T;
    },
    async fail(name: string, args: Record<string, unknown>) {
      const res = await call(name, args);
      expect(res.isError, `${name} unexpectedly succeeded: ${res.text}`).toBe(true);
      if (res.text.startsWith("{")) return (JSON.parse(res.text) as ErrorBody).error;
      return { code: "validation", message: res.text };
    },
  };
}

const addLogin = (s: Session, extra: Record<string, unknown> = {}) =>
  s.ok<{ added: Preview }>("vault_add", { kind: "login", label: "GitHub", site: "github.com", fields: { username: USERNAME, password: PASSWORD, totp: SEED }, ...extra });

describe("tool surface", () => {
  it("registers list/show for vault:read and add/update/remove for vault:write, with no card kind anywhere", async () => {
    expect(await (await connect({ scopes: ["vault:read"] })).names()).toEqual(["vault_list", "vault_show"]);
    expect(await (await connect({ scopes: ["vault:write"] })).names()).toEqual(["vault_add", "vault_remove", "vault_update"]);
    expect(await (await connect({ scopes: ["tasks"] })).names()).not.toContain("vault_add");
    const s = await connect({ scopes: ["admin"] });
    expect((await s.names()).filter((n) => n.startsWith("vault_"))).toEqual(["vault_add", "vault_list", "vault_remove", "vault_show", "vault_update"]);
  });
});

describe("vault_add", () => {
  it("creates an entry the vault stores encrypted, returning a preview with masked hints only", async () => {
    const s = await connect();
    const { added } = await addLogin(s, { tags: ["work"] });
    expect(added).toMatchObject({ kind: "login", label: "GitHub", site: "github.com", fields: ["username", "password", "totp"], hints: { username: "a***@example.com" }, tags: ["work"] });
    expect(added.id).toMatch(/^sec_[a-z0-9]{12}$/);
    expect(await vault.getField(added.id, "password")).toBe(PASSWORD);
    expect(await vault.getField(added.id, "totp")).toBe(SEED);
    const raw = readFileSync(vaultFile, "utf8");
    for (const secret of SECRETS) expect(raw).not.toContain(secret);
    expect(statSync(vaultFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "vault")).mode & 0o777).toBe(0o700);
  });

  it("registers submitted values with the daemon's redactor before anything else", async () => {
    const s = await connect();
    await s.ok("vault_add", { kind: "api_key", label: "Stripe", fields: { key: API_KEY, service: "stripe" } });
    expect(redactor.redact(`token ${API_KEY}`)).toBe("token [REDACTED]");
    expect(redactor.redact("service stripe")).toBe("service stripe");
  });

  it("supports every kind, including generic fields", async () => {
    const s = await connect();
    await s.ok("vault_add", { kind: "totp", label: "AWS root", fields: { seed: SEED, issuer: "AWS", account: "root" } });
    await s.ok("vault_add", { kind: "note", label: "Recovery codes", fields: { text: NOTE } });
    await s.ok("vault_add", { kind: "generic", label: "Router", site: "192.168.1.1", fields: { admin_pin: fake("pin-1234") } });
    mustHide.push(fake("pin-1234"));
    const { entries } = await s.ok<{ entries: Preview[] }>("vault_list", {});
    expect(entries.map((e) => [e.kind, e.label, e.fields])).toEqual([
      ["totp", "AWS root", ["seed", "issuer", "account"]],
      ["note", "Recovery codes", ["text"]],
      ["generic", "Router", ["admin_pin"]],
    ]);
  });

  it("generates a password on the server and never returns it", async () => {
    const s = await connect();
    const res = await s.ok<{ added: Preview; generated: string[] }>("vault_add", { kind: "login", label: "New account", site: "acme.test", fields: { username: "bob" }, generate: { length: 32, symbols: false } });
    expect(res.generated).toEqual(["password"]);
    expect(res.added.fields).toEqual(["username", "password"]);
    const value = await vault.getField(res.added.id, "password");
    mustHide.push(value);
    expect(value).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(redactor.redact(value)).toBe("[REDACTED]");
  });

  it("refuses a duplicate kind+label+site unless overwrite is set, then replaces in place", async () => {
    const s = await connect();
    const { added } = await addLogin(s);
    const before = readFileSync(vaultFile, "utf8");
    const conflict = await s.fail("vault_add", { kind: "login", label: "github", site: "https://www.github.com/login", fields: { password: NEW_PASSWORD } });
    expect(conflict.code).toBe("vault_conflict");
    expect(conflict.message).toContain(added.id);
    expect(conflict.message).toContain("overwrite");
    expect(readFileSync(vaultFile, "utf8")).toBe(before);
    expect(await vault.getField(added.id, "password")).toBe(PASSWORD);

    const { replaced } = await s.ok<{ replaced: Preview }>("vault_add", { kind: "login", label: "GitHub", site: "github.com", fields: { username: "carol", password: NEW_PASSWORD }, overwrite: true });
    expect(replaced).toMatchObject({ id: added.id, createdAt: added.createdAt, fields: ["username", "password"], tags: [] });
    expect(await vault.getField(added.id, "password")).toBe(NEW_PASSWORD);
    await expect(vault.getField(added.id, "totp")).rejects.toThrow(/no field "totp"/);
    expect(await vault.list()).toHaveLength(1);
  });

  it("does not treat another site or kind as a conflict, and will not overwrite an ambiguous match", async () => {
    const s = await connect();
    await addLogin(s);
    await addLogin(s, { site: "gitlab.com" });
    await s.ok("vault_add", { kind: "note", label: "GitHub", fields: { text: NOTE } });
    expect(await vault.list()).toHaveLength(3);
    // Duplicates can still exist from the CLI, which never refuses them.
    await vault.add({ kind: "login", label: "GitHub", site: "github.com", fields: { password: NEW_PASSWORD } });
    const err = await s.fail("vault_add", { kind: "login", label: "GitHub", site: "github.com", fields: { password: PASSWORD }, overwrite: true });
    expect(err.code).toBe("vault_conflict");
    expect(err.message).toMatch(/several match/);
  });
});

describe("vault_update", () => {
  it("adds new fields freely but needs overwrite to change an existing value", async () => {
    const s = await connect();
    const { added } = await s.ok<{ added: Preview }>("vault_add", { kind: "login", label: "Site", site: "example.com", fields: { password: PASSWORD } });
    const res = await s.ok<{ updated: Preview; fields_set: string[]; fields_removed: string[] }>("vault_update", { id: added.id, fields: { username: USERNAME } });
    expect(res).toMatchObject({ fields_set: ["username"], fields_removed: [], updated: { fields: ["password", "username"], hints: { username: "a***@example.com" } } });

    const conflict = await s.fail("vault_update", { id: added.id, fields: { password: NEW_PASSWORD } });
    expect(conflict).toMatchObject({ code: "vault_conflict" });
    expect(conflict.message).toMatch(/already has password.*overwrite: true/);
    expect(await vault.getField(added.id, "password")).toBe(PASSWORD);

    await s.ok("vault_update", { id: added.id, fields: { password: NEW_PASSWORD }, overwrite: true });
    expect(await vault.getField(added.id, "password")).toBe(NEW_PASSWORD);
    expect(redactor.redact(NEW_PASSWORD)).toBe("[REDACTED]");
  });

  it("removes named fields, replaces the whole field set, and keeps required fields", async () => {
    const s = await connect();
    const { added } = await addLogin(s);
    const removed = await s.ok<{ updated: Preview; fields_removed: string[] }>("vault_update", { id: added.id, remove_fields: ["totp"] });
    expect(removed.fields_removed).toEqual(["totp"]);
    expect(removed.updated.fields).toEqual(["username", "password"]);

    const missing = await s.fail("vault_update", { id: added.id, remove_fields: ["totp"] });
    expect(missing.code).toBe("vault_not_found");

    const required = await s.fail("vault_update", { id: added.id, remove_fields: ["password"] });
    expect(required).toMatchObject({ code: "invalid_input" });
    expect(required.message).toMatch(/needs password or totp/);
    expect(await vault.getField(added.id, "password")).toBe(PASSWORD);

    const replaced = await s.ok<{ updated: Preview; fields_removed: string[] }>("vault_update", { id: added.id, fields: { password: NEW_PASSWORD }, replace_fields: true });
    expect(replaced.updated.fields).toEqual(["password"]);
    expect(replaced.fields_removed).toEqual(["username"]);
    expect(await vault.getField(added.id, "password")).toBe(NEW_PASSWORD);
  });

  it("rotates a secret with generate only when overwrite is set", async () => {
    const s = await connect();
    const { added } = await addLogin(s);
    expect((await s.fail("vault_update", { id: added.id, generate: {} })).code).toBe("vault_conflict");
    const res = await s.ok<{ generated: string[] }>("vault_update", { id: added.id, generate: { length: 40 }, overwrite: true });
    expect(res.generated).toEqual(["password"]);
    const value = await vault.getField(added.id, "password");
    mustHide.push(value);
    expect(value).not.toBe(PASSWORD);
    expect(value).toHaveLength(40);
    expect((await s.fail("vault_update", { id: added.id, generate: { field: "totp" }, overwrite: true })).message).toMatch(/cannot be generated/);
    expect((await s.fail("vault_update", { id: added.id, generate: { field: "url" }, overwrite: true })).message).toMatch(/not secret/);
  });

  it("changes label, site and tags; an empty site removes it", async () => {
    const s = await connect();
    const { added } = await addLogin(s);
    const { updated } = await s.ok<{ updated: Preview }>("vault_update", { id: added.id, label: "GitHub (work)", site: "https://GIST.github.com/x", tags: ["work", "dev"] });
    expect(updated).toMatchObject({ label: "GitHub (work)", site: "gist.github.com", tags: ["work", "dev"], createdAt: added.createdAt });
    const cleared = await s.ok<{ updated: Preview }>("vault_update", { id: added.id, site: "" });
    expect(cleared.updated.site).toBeUndefined();
    expect(await vault.getField(added.id, "password")).toBe(PASSWORD);
  });

  it("rejects empty updates, unknown ids, contradictory flags and saved cards", async () => {
    const s = await connect();
    const { added } = await addLogin(s);
    expect((await s.fail("vault_update", { id: added.id })).message).toMatch(/Nothing to update/);
    expect((await s.fail("vault_update", { id: "sec_doesnotexist", label: "x" })).code).toBe("vault_not_found");
    expect((await s.fail("vault_update", { id: added.id, fields: { totp: SEED }, remove_fields: ["totp"] })).message).toMatch(/both set and removed/);
    expect((await s.fail("vault_update", { id: added.id, fields: { username: "x" }, remove_fields: ["totp"], replace_fields: true })).message).toMatch(/replace_fields/);
    expect((await s.fail("vault_update", { id: added.id, replace_fields: true })).message).toMatch(/needs the new fields/);
    const card = await plantLegacyCard(vault, { number: "4242424242424242" });
    mustHide.push("4242424242424242");
    expect((await s.fail("vault_update", { id: card, label: "x" })).code).toBe("vault_cards_not_stored");
  });
});

describe("vault_list and vault_show", () => {
  it("return metadata, field names and masked hints but no values of any kind", async () => {
    const s = await connect({ withRedactor: false });
    await vault.add({ kind: "login", label: "GitHub", site: "github.com", fields: { username: USERNAME, password: PASSWORD, totp: SEED }, tags: ["dev"] });
    await vault.add({ kind: "api_key", label: "Stripe", fields: { key: API_KEY, service: "stripe" } });
    await vault.add({ kind: "note", label: "Recovery", fields: { text: NOTE } });
    await vault.add({ kind: "totp", label: "AWS", fields: { seed: SEED, issuer: "AWS" } });
    const card = await plantLegacyCard(vault, { number: "4242424242424242", cvc: "123" });
    mustHide.push("4242424242424242");

    const all = await s.ok<{ count: number; entries: Preview[] }>("vault_list", {});
    expect(all.count).toBe(4);
    expect(all.entries.map((e) => e.label)).toEqual(["AWS", "GitHub", "Recovery", "Stripe"]);
    expect(all.entries.find((e) => e.label === "Stripe")).toMatchObject({ fields: ["key", "service"], hints: { service: "stripe" } });
    expect(all.entries.find((e) => e.label === "GitHub")?.hints).toEqual({ username: "a***@example.com" });
    expect(all.entries.some((e) => e.kind === "card" || e.id === card)).toBe(false);

    expect((await s.ok<{ entries: Preview[] }>("vault_list", { site: "gist.github.com" })).entries.map((e) => e.label)).toEqual(["GitHub"]);
    expect((await s.ok<{ entries: Preview[] }>("vault_list", { kind: "totp" })).entries.map((e) => e.label)).toEqual(["AWS"]);
    expect((await s.ok<{ entries: Preview[] }>("vault_list", { query: "dev" })).entries.map((e) => e.label)).toEqual(["GitHub"]);

    const github = all.entries.find((e) => e.label === "GitHub") as Preview;
    expect((await s.ok<{ entry: Preview }>("vault_show", { id: github.id })).entry).toEqual(github);
    expect((await s.fail("vault_show", { id: "sec_missing00000" })).code).toBe("vault_not_found");
    expect((await s.fail("vault_show", { id: card })).code).toBe("vault_not_found");
  });
});

describe("vault_remove", () => {
  it("deletes by id and reports a missing id without touching the vault file", async () => {
    const s = await connect();
    const { added } = await addLogin(s);
    expect(await s.ok("vault_remove", { id: added.id })).toEqual({ removed: true, id: added.id, kind: "login", label: "GitHub" });
    expect(await vault.preview(added.id)).toBeUndefined();

    const bak = readFileSync(`${vaultFile}.bak`, "utf8");
    const mtime = statSync(vaultFile).mtimeMs;
    expect(await s.ok("vault_remove", { id: added.id })).toEqual({ removed: false, id: added.id, reason: "not_found" });
    expect(readFileSync(`${vaultFile}.bak`, "utf8")).toBe(bak);
    expect(statSync(vaultFile).mtimeMs).toBe(mtime);
  });

  it("can delete a card record an older version saved", async () => {
    const s = await connect();
    const card = await plantLegacyCard(vault, { number: "4242424242424242" });
    mustHide.push("4242424242424242");
    expect(await s.ok("vault_remove", { id: card })).toMatchObject({ removed: true, kind: "card" });
  });
});

describe("validation", () => {
  it("rejects bad ids, field names, kinds, labels and tags at the protocol level", async () => {
    const s = await connect();
    for (const id of ["../../etc/passwd", "sec_x/../y", "sec x", "", "a".repeat(65)]) {
      expect((await s.fail("vault_remove", { id })).message, id).toContain("Input validation error");
      expect((await s.fail("vault_show", { id })).message, id).toContain("Input validation error");
    }
    const bad: Array<Record<string, unknown>> = [
      { kind: "card", label: "Visa", fields: { number: "4242424242424242" } },
      { kind: "login", label: "x", fields: { Password: PASSWORD } },
      { kind: "login", label: "x", fields: { "../password": PASSWORD } },
      { kind: "login", label: "x", fields: { password: "" } },
      { kind: "login", label: "  ", fields: { password: PASSWORD } },
      { kind: "login", label: "evil\u001b[2J", fields: { password: PASSWORD } },
      { kind: "login", label: "bidi‮txt", fields: { password: PASSWORD } },
      { kind: "login", label: "x", fields: { password: PASSWORD }, tags: ["ok", "bad\ntag"] },
    ];
    for (const args of bad) expect((await s.fail("vault_add", args)).message, JSON.stringify(args.label)).toContain("Input validation error");
    mustHide.push("4242424242424242");
    expect(await vault.list()).toHaveLength(0);
  });

  it("rejects values that are too long without echoing them", async () => {
    const s = await connect();
    const huge = `HUGE-SECRET-${"z".repeat(9000)}`;
    mustHide.push("HUGE-SECRET-");
    const err = await s.fail("vault_add", { kind: "note", label: "Big", fields: { text: huge } });
    expect(err.message).toContain("Input validation error");
  });

  it("rejects sites that are not hostnames, without echoing them", async () => {
    const s = await connect();
    for (const site of ["../../etc/passwd", "..", "file:///etc/passwd", "*.github.com", "user:pw@github.com", "git hub.com", "evil.com\u001b[31m", "javascript:alert(1)"]) {
      const err = await s.fail("vault_add", { kind: "login", label: "x", site, fields: { password: PASSWORD } });
      expect(err, site).toMatchObject({ code: "invalid_input", message: "Invalid site: expected a hostname such as github.com (or a URL on it)" });
      expect((await s.fail("vault_list", { site })).code).toBe("invalid_input");
    }
    expect(await vault.list()).toHaveLength(0);
  });

  it("applies the vault's own per-kind rules without echoing values", async () => {
    const s = await connect();
    const wrongField = await s.fail("vault_add", { kind: "login", label: "x", fields: { key: API_KEY } });
    expect(wrongField).toMatchObject({ code: "invalid_input" });
    expect(wrongField.message).toMatch(/not valid for kind login/);
    const badSeed = await s.fail("vault_add", { kind: "totp", label: "x", fields: { seed: "not!base32!seed!value" } });
    mustHide.push("not!base32!seed!value");
    expect(badSeed).toMatchObject({ code: "invalid_input", message: "TOTP secret is not valid base32" });
    expect((await s.fail("vault_add", { kind: "note", label: "x" })).message).toMatch(/Pass fields, generate, or both/);
    expect((await s.fail("vault_add", { kind: "login", label: "x", fields: { password: PASSWORD }, generate: {} })).message).toMatch(/both given/);
  });

  it("hides internal errors and keeps submitted values out of logs", async () => {
    const failing: Vault = Object.assign(Object.create(vault) as FileVault, {
      add: async () => {
        throw new Error(`disk exploded while writing ${PASSWORD}`);
      },
    });
    const s = await connect({ vault: failing });
    const err = await s.fail("vault_add", { kind: "login", label: "Boom", fields: { password: PASSWORD } });
    expect(err).toEqual({ code: "internal", message: "internal error (request req_test)" });
    expect(logs.join("\n")).toContain("disk exploded while writing [REDACTED]");
  });
});

describe("locked and missing vaults", () => {
  it("opens a passphrase vault from the environment without prompting, and reports vault_locked otherwise", async () => {
    const file = join(dir, "pp", "vault.json");
    const setup = createVault({ file, kdf: FAST_KDF, env: {}, keychain: false });
    await setup.init({ type: "passphrase", passphrase: "correct horse battery" });
    await setup.add({ kind: "login", label: "Locked", fields: { password: PASSWORD } });

    let prompted = false;
    const noEnv = createVault({ file, kdf: FAST_KDF, env: {}, keychain: false });
    const locked = await connect({ vault: noEnv });
    const err = await locked.fail("vault_list", {});
    expect(err.code).toBe("vault_locked");
    expect(err.message).toContain("PENNY_CUA_VAULT_PASSPHRASE");
    expect((await locked.fail("vault_add", { kind: "note", label: "x", fields: { text: NOTE } })).code).toBe("vault_locked");
    expect((await locked.fail("vault_remove", { id: "sec_anything0000" })).code).toBe("vault_locked");

    const wrong = createVault({ file, kdf: FAST_KDF, env: { PENNY_CUA_VAULT_PASSPHRASE: "wrong passphrase" }, keychain: false });
    expect((await (await connect({ vault: wrong })).fail("vault_list", {})).code).toBe("vault_locked");

    const withEnv = createVault({ file, kdf: FAST_KDF, env: { PENNY_CUA_VAULT_PASSPHRASE: "correct horse battery" }, keychain: false, promptPassphrase: async () => ((prompted = true), "x") });
    const open = await connect({ vault: withEnv });
    expect((await open.ok<{ entries: Preview[] }>("vault_list", {})).entries.map((e) => e.label)).toEqual(["Locked"]);
    expect(prompted).toBe(false);
  });

  it("unlocks the daemon's lazy vault on first use and reports a vault that does not exist yet", async () => {
    const lazy = new LazyVault(vaultFile, () => createVault({ file: vaultFile, env: {}, keychain: false }));
    expect(lazy.unlocked).toBe(false);
    await vault.add({ kind: "login", label: "Lazy", fields: { password: PASSWORD } });
    const s = await connect({ vault: lazy });
    expect((await s.ok<{ count: number }>("vault_list", {})).count).toBe(1);
    expect(lazy.unlocked).toBe(true);

    const nowhere = join(dir, "missing", "vault.json");
    const absent = await connect({ vault: new LazyVault(nowhere, () => createVault({ file: nowhere, env: {}, keychain: false })) });
    const err = await absent.fail("vault_add", { kind: "note", label: "x", fields: { text: NOTE } });
    expect(err).toMatchObject({ code: "vault_not_initialized" });
    expect(err.message).toContain("penny-cua vault init");
    expect(err.message).not.toContain(dir);
  });
});

describe("interoperability", () => {
  let t: TestContext | undefined;
  afterEach(() => t?.cleanup());

  it("a login added over MCP is found by vault_search and typed by fill_secret and sign_in", async () => {
    t = await makeTestContext({}, (ctx) => createIdentityTools(ctx));
    t.driver.allowInputs("#user", "#pass");
    const s = await connect({ vault: t.vault, withRedactor: t.redactor });
    const { added } = await s.ok<{ added: Preview }>("vault_add", { kind: "login", label: "GitHub", site: "github.com", fields: { username: USERNAME, password: PASSWORD, totp: SEED } });

    expect(toolText(await t.run("vault_search", { site: "github.com" }))).toContain(added.id);
    expect(toolText(await t.run("fill_secret", { secret_id: added.id, field: "password", selector: "#pass" }))).toBe("filled password of GitHub");
    expect(t.driver.callsTo("fill")).toEqual([["#pass", PASSWORD]]);
    const seedFill = await t.run("fill_secret", { secret_id: added.id, field: "totp", selector: "#pass" });
    expect(seedFill.isError).toBe(true);
    expect(toolText(seedFill)).toMatch(/fill_totp/);

    await s.ok("vault_update", { id: added.id, fields: { password: NEW_PASSWORD }, overwrite: true });
    await t.run("sign_in", { site: "github.com", username_selector: "#user", password_selector: "#pass" });
    expect(t.driver.callsTo("fill").slice(-2)).toEqual([
      ["#user", USERNAME],
      ["#pass", NEW_PASSWORD],
    ]);
    seen.push(t.observed());
  });

  it("an entry saved by the identity tools is listed and editable over MCP", async () => {
    t = await makeTestContext({}, (ctx) => createIdentityTools(ctx));
    const s = await connect({ vault: t.vault, withRedactor: t.redactor });
    t.driver.pageUrl = "https://acme.test/signup";
    const generated = await t.run("generate_secret", { label: "Acme", username: "dana" });
    const id = String(generated.structured?.["secret_id"]);
    mustHide.push(await t.vault.getField(id, "password"));
    const { entry } = await s.ok<{ entry: Preview }>("vault_show", { id });
    expect(entry).toMatchObject({ kind: "login", label: "Acme", site: "acme.test", fields: ["password", "username"] });
    await s.ok("vault_update", { id, tags: ["signup"] });
    expect((await t.vault.preview(id))?.tags).toEqual(["signup"]);
    seen.push(t.observed());
  });

  it("shares one store with the CLI in both directions", async () => {
    const home = join(dir, "home");
    const p = paths(home);
    const env = {};
    let out = "";
    const cliVault = () => createVault({ file: p.vaultFile, kdf: FAST_KDF, env, keychain: false, warn: () => undefined });
    const cli = async (args: string[], stdin = ""): Promise<string> => {
      out = "";
      const input = new PassThrough();
      input.end(stdin);
      const io: CliIO = { stdout: (x) => void (out += x), stderr: () => undefined, prompt: { input, output: new PassThrough() }, interactive: false, setExitCode: () => undefined, env };
      const v = cliVault();
      const program = new Command().exitOverride();
      registerVaultCli(program, { config: configSchema.parse({}), paths: p, getVault: async () => v, io });
      await program.parseAsync(["node", "penny-cua", "vault", ...args]);
      return out;
    };
    await cli(["init", "--method", "keyfile"]);
    await cli(["add", "api_key", "--label", "Stripe", "--stdin"], JSON.stringify({ key: API_KEY, service: "stripe" }));
    const s = await connect({ vault: cliVault() });

    const listed = await s.ok<{ entries: Preview[] }>("vault_list", {});
    expect(listed.entries.map((e) => [e.kind, e.label, e.fields])).toEqual([["api_key", "Stripe", ["key", "service"]]]);
    const { added } = await s.ok<{ added: Preview }>("vault_add", { kind: "login", label: "GitHub", site: "github.com", fields: { username: USERNAME, password: PASSWORD } });

    const json = JSON.parse(await cli(["list", "--json"])) as Preview[];
    expect(json.map((e) => e.label)).toEqual(["GitHub", "Stripe"]);
    expect(await cli(["show", added.id])).toContain("fields:  username, password");
    await s.ok("vault_update", { id: listed.entries[0]?.id, fields: { key: NEW_PASSWORD }, overwrite: true });
    expect(await cliVault().getField(listed.entries[0]?.id ?? "", "key")).toBe(NEW_PASSWORD);
    await cli(["remove", added.id, "--yes"]);
    expect((await s.fail("vault_show", { id: added.id })).code).toBe("vault_not_found");
  });
});
