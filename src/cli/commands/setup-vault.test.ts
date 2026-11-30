import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createVault } from "../../vault/index.js";
import { storeVaultPassphrase, vaultToKeyfile, withEnvValue } from "./setup-vault.js";

let dir: string;
let vaultFile: string;
let envFile: string;
const PASS = "correct horse battery";
const KDF = { opslimit: 1, memlimit: 8 * 1024 * 1024 };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "penny-setup-vault-"));
  vaultFile = join(dir, "vault", "vault.json");
  envFile = join(dir, "service.env");
  const vault = createVault({ file: vaultFile, kdf: KDF, env: {} });
  await vault.init({ type: "passphrase", passphrase: PASS, kdf: KDF });
  vault.lock();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("withEnvValue", () => {
  it.each(["plain", "has space", "it's", 'say "hi"', "back`tick", "a#b", "c\\nd", "p@ss=word"])("round-trips %j through the env parser", (value) => {
    const text = withEnvValue("OTHER=1\n", "PENNY_CUA_VAULT_PASSPHRASE", value);
    expect(parseEnv(text ?? "")).toEqual({ OTHER: "1", PENNY_CUA_VAULT_PASSPHRASE: value });
  });

  it("replaces an earlier line instead of adding a second", () => {
    const text = withEnvValue("export PENNY_CUA_VAULT_PASSPHRASE=old\nOTHER=1\n", "PENNY_CUA_VAULT_PASSPHRASE", "new") ?? "";
    expect(text.match(/PENNY_CUA_VAULT_PASSPHRASE/g)).toHaveLength(1);
    expect(parseEnv(text)).toEqual({ OTHER: "1", PENNY_CUA_VAULT_PASSPHRASE: "new" });
  });

  it("refuses what it cannot write back exactly", () => {
    expect(withEnvValue("", "K", "two\nlines")).toBeUndefined();
    expect(withEnvValue("", "K", "all'three\"kinds`of")).toBeUndefined();
  });
});

describe("storeVaultPassphrase", () => {
  it("writes a verified passphrase to service.env with mode 600 and keeps other lines", async () => {
    writeFileSync(envFile, "TELEGRAM_TOKEN=abc\n");
    expect(await storeVaultPassphrase({ vaultFile, envFile }, PASS)).toBeUndefined();
    expect(parseEnv(readFileSync(envFile, "utf8"))).toEqual({ TELEGRAM_TOKEN: "abc", PENNY_CUA_VAULT_PASSPHRASE: PASS });
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
  });

  it("writes nothing for a wrong passphrase", async () => {
    expect(await storeVaultPassphrase({ vaultFile, envFile }, "not the passphrase")).toContain("does not open the vault");
    expect(() => readFileSync(envFile)).toThrow();
  });
});

describe("vaultToKeyfile", () => {
  it("re-protects the vault so it opens with no passphrase", async () => {
    expect(await vaultToKeyfile({ vaultFile }, PASS)).toBeUndefined();
    expect(JSON.parse(readFileSync(vaultFile, "utf8")).protection).toBe("keyfile");
    const vault = createVault({ file: vaultFile, kdf: KDF, env: {}, warn: () => undefined });
    await vault.unlock();
    expect(vault.unlocked).toBe(true);
  });

  it("leaves the vault alone for a wrong passphrase", async () => {
    expect(await vaultToKeyfile({ vaultFile }, "nope nope nope")).toContain("does not open the vault");
    expect(JSON.parse(readFileSync(vaultFile, "utf8")).protection).toBe("passphrase");
  });
});
