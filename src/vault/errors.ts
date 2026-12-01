import { PennyError } from "../util/errors.js";

export type VaultErrorReason =
  | "locked"
  | "not_initialized"
  | "already_initialized"
  | "bad_credentials"
  | "corrupt"
  | "unsupported_version"
  | "keychain_unavailable"
  | "not_found"
  | "conflict"
  | "invalid_input"
  | "cards_not_stored";

/** Every vault failure. `code` is `vault_<reason>`; messages never contain secret values. */
export class VaultError extends PennyError {
  constructor(
    message: string,
    readonly reason: VaultErrorReason,
    status = 500,
  ) {
    super(message, `vault_${reason}`, status);
    this.name = "VaultError";
  }
}
