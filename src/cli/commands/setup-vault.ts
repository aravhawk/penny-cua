import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../../util/fs.js";
import { errorMessage } from "../../util/errors.js";
import { createVault } from "../../vault/index.js";

const KEY = "PENNY_CUA_VAULT_PASSPHRASE";

/**
 * KEY=value with the value quoted so node's env parser reads it back unchanged, replacing any earlier KEY line.
 * Undefined when the value cannot be written safely (a line break, or every quote character in use).
 */
export function withEnvValue(text: string, key: string, value: string): string | undefined {
  if (/[\r\n]/.test(value)) return undefined;
  const quote = ["'", "`", '"'].find((q) => !value.includes(q) && (q !== '"' || !value.includes("\\n")));
  if (!quote) return undefined;
  const kept = text.split("\n").filter((line) => !new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line));
  while (kept.at(-1) === "") kept.pop();
  return `${[...kept, `${key}=${quote}${value}${quote}`].join("\n")}\n`;
}

/** Check the passphrase opens the vault, then keep it in the service's env file (mode 600). Returns what went wrong. */
export async function storeVaultPassphrase(opts: { vaultFile: string; envFile: string }, passphrase: string): Promise<string | undefined> {
  const next = withEnvValue(existsSync(opts.envFile) ? readFileSync(opts.envFile, "utf8") : "", KEY, passphrase);
  if (next === undefined) return "That passphrase has characters service.env cannot hold; use penny-cua vault passwd --method keyfile instead.";
  const vault = createVault({ file: opts.vaultFile, env: { [KEY]: passphrase } });
  try {
    await vault.unlock();
  } catch {
    return "That passphrase does not open the vault.";
  } finally {
    vault.lock();
  }
  writeFileAtomic(opts.envFile, next, 0o600);
  return undefined;
}

/** Re-protect the vault with a key file so a service can open it unattended. Returns what went wrong. */
export async function vaultToKeyfile(opts: { vaultFile: string }, passphrase: string | undefined): Promise<string | undefined> {
  const vault = createVault({ file: opts.vaultFile, env: passphrase ? { [KEY]: passphrase } : {} });
  try {
    await vault.unlock();
    await vault.changeProtection({ type: "keyfile" });
    return undefined;
  } catch (err) {
    return passphrase ? "That passphrase does not open the vault." : errorMessage(err);
  } finally {
    vault.lock();
  }
}
