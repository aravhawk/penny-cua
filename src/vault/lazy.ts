import type { GenerateOptions, Redactor, SecretInput, SecretKind, SecretPreview, Vault } from "../types.js";
import { NotFoundError } from "../util/errors.js";
import { existsSync } from "node:fs";
import { VaultError } from "./errors.js";
import type { FileVault } from "./vault.js";

/**
 * The daemon starts before anyone has run `penny-cua vault init`. This wrapper behaves as an empty
 * vault until the vault file appears, then delegates (so a vault created while `serve` runs is picked up).
 */
export class LazyVault implements Vault {
  constructor(
    private readonly file: string,
    private readonly open: () => FileVault,
  ) {}

  private inner: FileVault | undefined;

  private get real(): FileVault | undefined {
    if (!existsSync(this.file)) return undefined;
    this.inner ??= this.open();
    return this.inner;
  }

  get unlocked(): boolean {
    return this.inner?.unlocked ?? false;
  }

  /** Unlocks without prompting (environment, keychain or key file). Fails with vault_not_initialized before `vault init`. */
  async unlock(): Promise<void> {
    const real = this.real;
    if (!real) throw new VaultError("There is no vault yet. Run on the host: penny-cua vault init", "not_initialized", 404);
    await real.unlock();
  }

  async list(filter?: { kind?: SecretKind; site?: string; query?: string }): Promise<SecretPreview[]> {
    return this.real ? this.real.list(filter) : [];
  }

  async preview(id: string): Promise<SecretPreview | undefined> {
    return this.real?.preview(id);
  }

  async add(input: SecretInput): Promise<SecretPreview> {
    if (!this.real) throw new NotFoundError("vault (run: penny-cua vault init)");
    return this.real.add(input);
  }

  async update(id: string, patch: Partial<Omit<SecretInput, "kind">>): Promise<SecretPreview> {
    if (!this.real) throw new NotFoundError("vault (run: penny-cua vault init)");
    return this.real.update(id, patch);
  }

  async remove(id: string): Promise<boolean> {
    return this.real ? this.real.remove(id) : false;
  }

  async getField(id: string, field: string): Promise<string> {
    if (!this.real) throw new NotFoundError(`secret ${id}`);
    return this.real.getField(id, field);
  }

  async totp(id: string, field?: string): Promise<{ code: string; expiresInSec: number }> {
    if (!this.real) throw new NotFoundError(`secret ${id}`);
    return this.real.totp(id, field);
  }

  generate(opts?: GenerateOptions): string {
    if (this.real) return this.real.generate(opts);
    return this.open().generate(opts);
  }

  async registerRedactions(redactor: Redactor): Promise<void> {
    await this.real?.registerRedactions(redactor);
  }

  lock(): void {
    this.inner?.lock();
  }
}
