import type { Paths } from "../config/paths.js";
import { promptHidden } from "./prompt.js";
import { createVault, type FileVault, type VaultOptions } from "./vault.js";

export { createVault } from "./vault.js";
export type { NewProtection, VaultAdmin } from "./vault.js";
export { generatePassphrase, generatePassword } from "./generate.js";
export { PromptAbortedError, confirm, promptHidden, promptLine, type PromptIO } from "./prompt.js";

/**
 * Vault for interactive CLI use: prompts for the passphrase on stderr (hidden input) when the vault
 * is passphrase-protected and no PENNY_CUA_VAULT_PASSPHRASE[_FILE] is set. The daemon should use
 * `createVault({ file: paths.vaultFile })` instead, which never prompts.
 */
export function openVaultForCli(opts: { paths: Pick<Paths, "vaultFile">; warn?: (message: string) => void } & Partial<Omit<VaultOptions, "file">>): FileVault {
  const { paths, ...rest } = opts;
  return createVault({
    warn: (message) => process.stderr.write(`${message}\n`),
    promptPassphrase: promptHidden,
    ...rest,
    file: paths.vaultFile,
  });
}
