import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GenerateOptions, Redactor, SecretInput, SecretKind, SecretPreview, Vault } from "../types.js";
import { FIELD_NAME_PATTERN, SECRET_FIELDS } from "../types.js";
import { InvalidInputError } from "../util/errors.js";
import { writeFileAtomic } from "../util/fs.js";
import { newId } from "../util/ids.js";
import { b64, deriveKey, newKdf, open, randomKey, seal, wipe, type KdfParams } from "./crypto.js";
import { VaultError } from "./errors.js";
import {
  CURRENT_VERSION,
  EXPORT_AD,
  MANIFEST_AD,
  exportFileSchema,
  exportPayloadSchema,
  manifestSchema,
  migrateVaultFile,
  recordAd,
  recordSchema,
  wrappedKeyAd,
  type Manifest,
  type Migration,
  type Protection,
  type SealedRecord,
  type SecretRecord,
  type VaultFile,
  type VaultHeader,
} from "./format.js";
import { generatePassphrase, generatePassword } from "./generate.js";
import { PUBLIC_FIELDS, hintFor } from "./hints.js";
import { detectKeychain, type Keychain } from "./keychain.js";
import { hostCovers, normalizeSite } from "./site.js";
import { generateTotp, parseTotpSecret } from "./totp.js";

export type NewProtection =
  | { type: "passphrase"; passphrase: string; kdf?: { opslimit?: number; memlimit?: number } }
  | { type: "keychain" }
  | { type: "keyfile" };

export interface VaultOptions {
  /** Vault file path (paths.vaultFile). Key files live next to it. */
  file: string;
  /** Argon2id cost for new passphrases and exports. Default 3 passes / 64 MiB. */
  kdf?: { opslimit?: number; memlimit?: number };
  /** Defaults to process.env. Reads PENNY_CUA_VAULT_PASSPHRASE / PENNY_CUA_VAULT_PASSPHRASE_FILE. */
  env?: NodeJS.ProcessEnv;
  /** Keychain backend, `false` to disable, or omit to auto-detect (macOS `security`, Linux `secret-tool`). */
  keychain?: Keychain | false;
  /** Asked for the passphrase on unlock when nothing else supplied it (CLI only; never set in the daemon). */
  promptPassphrase?: (message: string) => Promise<string>;
  warn?: (message: string) => void;
  now?: () => Date;
  /** Test hook for format migrations. */
  migrations?: Readonly<Record<number, Migration>>;
}

export interface VaultInfo {
  initialized: boolean;
  protection?: Protection;
  records?: number;
  createdAt?: string;
  updatedAt?: string;
  keychain?: string;
}

export interface ImportResult {
  added: number;
  replaced: number;
  skipped: number;
  /** Card records in the export, which are never imported. */
  cards: number;
}

/** The file-backed vault plus the administrative operations the CLI needs. */
export interface VaultAdmin extends Vault {
  info(): Promise<VaultInfo>;
  init(protection: NewProtection): Promise<void>;
  unlock(credentials?: { passphrase?: string }): Promise<void>;
  changeProtection(next: NewProtection): Promise<void>;
  exportEncrypted(passphrase: string): Promise<string>;
  importEncrypted(text: string, passphrase: string, opts?: { overwrite?: boolean }): Promise<ImportResult>;
}

const MIN_PASSPHRASE = 8;
const REQUIRED: Partial<Record<SecretKind, readonly string[]>> = {
  login: ["password", "totp"],
  totp: ["seed"],
  api_key: ["key"],
  note: ["text"],
};

interface Draft {
  header: VaultHeader;
  records: Map<string, SealedRecord>;
}

const digest = (r: SealedRecord): string => createHash("sha256").update(r.nonce).update(r.ciphertext).digest("hex");

function assertPassphrase(passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE) throw new InvalidInputError(`Passphrase must be at least ${MIN_PASSPHRASE} characters`);
}

/** Validates and normalises user input. Throws InvalidInputError; messages never echo field values. */
function normalizeInput(input: SecretInput): Omit<SecretRecord, "createdAt" | "updatedAt"> {
  if ((input.kind as string) === "card") throw new VaultError("penny-cua does not store card numbers. Payments go through Link: run penny-cua payments setup.", "cards_not_stored", 400);
  if (!(input.kind in SECRET_FIELDS)) throw new InvalidInputError(`Unknown secret kind: ${String(input.kind)}`);
  const label = input.label.trim();
  if (!label || label.length > 200) throw new InvalidInputError("Label must be 1-200 characters");
  const known = SECRET_FIELDS[input.kind];
  const fields: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.fields)) {
    if (typeof value !== "string") throw new InvalidInputError(`Field ${name} must be a string`);
    if (value === "") continue;
    if (!FIELD_NAME_PATTERN.test(name)) throw new InvalidInputError(`Invalid field name: ${name}`);
    if (known.length > 0 && !known.includes(name)) {
      throw new InvalidInputError(`Field "${name}" is not valid for kind ${input.kind} (allowed: ${known.join(", ")})`);
    }
    fields[name] = value;
  }
  const required = REQUIRED[input.kind];
  if (Object.keys(fields).length === 0) throw new InvalidInputError("A secret needs at least one non-empty field");
  if (required && !required.some((f) => f in fields)) throw new InvalidInputError(`A ${input.kind} secret needs ${required.join(" or ")}`);
  for (const f of ["totp", "seed"]) if (fields[f]) parseTotpSecret(fields[f]);
  const site = input.site?.trim() ? normalizeSite(input.site) : undefined;
  const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];
  return { kind: input.kind, label, ...(site ? { site } : {}), fields, tags };
}

/** Cards saved by an older version are kept only so they can be listed and deleted. */
function refuseCard(id: string, rec: Pick<SecretRecord, "kind" | "label">): void {
  if (rec.kind !== "card") return;
  throw new VaultError(
    `"${rec.label}" is a saved card. penny-cua no longer stores card numbers: payments go through Link (penny-cua payments setup). Delete saved cards with: penny-cua vault remove-cards`,
    "cards_not_stored",
    409,
  );
}

export class FileVault implements VaultAdmin {
  private dataKey: Uint8Array | undefined;
  private cache: { file: VaultFile; mtimeMs: number; size: number } | undefined;
  private unlocking: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly redactors = new Set<Redactor>();
  private keychainProbe: Promise<Keychain | undefined> | undefined;
  private warnedKeyfile = false;
  private warnedMode = false;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;

  constructor(private readonly opts: VaultOptions) {
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? (() => new Date());
  }

  get unlocked(): boolean {
    return this.dataKey !== undefined;
  }

  /* ------------------------------------------------------------ lifecycle */

  async info(): Promise<VaultInfo> {
    const keychain = await this.keychain();
    const extra = keychain ? { keychain: keychain.name } : {};
    if (!existsSync(this.opts.file)) return { initialized: false, ...extra };
    const file = this.readFile();
    return { initialized: true, protection: file.protection, records: file.records.length, createdAt: file.createdAt, updatedAt: file.updatedAt, ...extra };
  }

  async init(protection: NewProtection): Promise<void> {
    if (existsSync(this.opts.file)) throw new VaultError(`A vault already exists at ${this.opts.file}`, "already_initialized", 409);
    const dataKey = await randomKey();
    const now = this.now().toISOString();
    const wrapping = await this.createWrapping(protection);
    const wrappedKey = await seal(wrapping.kek, dataKey, wrappedKeyAd(wrapping.header));
    await wipe(wrapping.kek);
    const manifest = await this.sealManifest(dataKey, { revision: 0, records: {} });
    this.writeFile({ version: CURRENT_VERSION, createdAt: now, updatedAt: now, ...wrapping.header, wrappedKey, manifest, records: [] });
    this.dataKey = dataKey;
  }

  /** Decrypts the data key. Credentials come from the argument, then the environment, then the prompt callback. */
  async unlock(credentials: { passphrase?: string } = {}): Promise<void> {
    if (this.dataKey) return;
    this.unlocking ??= this.doUnlock(credentials).finally(() => {
      this.unlocking = undefined;
    });
    await this.unlocking;
  }

  lock(): void {
    const key = this.dataKey;
    this.dataKey = undefined;
    key?.fill(0);
  }

  private async doUnlock(credentials: { passphrase?: string }): Promise<void> {
    const file = this.readFile();
    const kek = await this.resolveKek(file, credentials);
    let dataKey: Uint8Array | null;
    try {
      dataKey = await open(kek, file.wrappedKey, wrappedKeyAd(file));
    } finally {
      await wipe(kek);
    }
    if (!dataKey) {
      throw new VaultError(
        file.protection === "passphrase" ? "Wrong passphrase, or the vault header was modified" : "The stored vault key does not open this vault (wrong key or modified header)",
        "bad_credentials",
        401,
      );
    }
    try {
      await this.verify(file, dataKey);
    } catch (err) {
      await wipe(dataKey);
      throw err;
    }
    this.dataKey = dataKey;
  }

  private async resolveKek(file: VaultFile, credentials: { passphrase?: string }): Promise<Uint8Array> {
    if (file.protection === "passphrase") {
      const passphrase = credentials.passphrase ?? this.envPassphrase() ?? (await this.opts.promptPassphrase?.("Vault passphrase: "));
      if (!passphrase) {
        throw new VaultError(
          "Vault is locked. Set PENNY_CUA_VAULT_PASSPHRASE or PENNY_CUA_VAULT_PASSPHRASE_FILE, or run a command that can prompt for the passphrase.",
          "locked",
          401,
        );
      }
      return deriveKey(passphrase, file.kdf as KdfParams);
    }
    const ref = file.keyRef as string;
    if (file.protection === "keychain") {
      const keychain = await this.keychain();
      if (!keychain) {
        throw new VaultError("This vault's key is in the OS keychain, which is not available here. Restore from an export instead.", "keychain_unavailable", 401);
      }
      const secret = await keychain.get(`vault-${ref}`);
      if (!secret) {
        throw new VaultError("The vault key was not found in the OS keychain (vault copied from another machine?). Use vault import with an export.", "bad_credentials", 401);
      }
      return Buffer.from(secret, "base64");
    }
    const keyPath = this.keyFilePath(ref);
    if (!existsSync(keyPath)) throw new VaultError(`Vault key file ${keyPath} is missing`, "bad_credentials", 401);
    this.warnKeyfile();
    return Buffer.from(readFileSync(keyPath, "utf8").trim(), "base64");
  }

  private envPassphrase(): string | undefined {
    const direct = this.env["PENNY_CUA_VAULT_PASSPHRASE"];
    if (direct) return direct;
    const file = this.env["PENNY_CUA_VAULT_PASSPHRASE_FILE"];
    if (!file) return undefined;
    try {
      return readFileSync(file, "utf8").replace(/\r?\n$/, "");
    } catch {
      throw new VaultError(`Cannot read PENNY_CUA_VAULT_PASSPHRASE_FILE (${file})`, "bad_credentials", 401);
    }
  }

  private keychain(): Promise<Keychain | undefined> {
    if (this.opts.keychain === false) return Promise.resolve(undefined);
    if (this.opts.keychain) return Promise.resolve(this.opts.keychain);
    this.keychainProbe ??= detectKeychain();
    return this.keychainProbe;
  }

  private keyFilePath(ref: string): string {
    return join(dirname(this.opts.file), `vault-${ref}.key`);
  }

  private warnKeyfile(): void {
    if (this.warnedKeyfile) return;
    this.warnedKeyfile = true;
    this.opts.warn?.(
      "WARNING: the vault key is stored in a plain file next to the vault. Anyone who can read your penny-cua home can decrypt your secrets. Prefer the OS keychain or a passphrase.",
    );
  }

  /** Builds the KEK and header fields for a protection method (storing the key for keychain/keyfile). */
  private async createWrapping(protection: NewProtection): Promise<{ kek: Uint8Array; header: Pick<VaultHeader, "protection" | "kdf" | "keyRef"> }> {
    if (protection.type === "passphrase") {
      assertPassphrase(protection.passphrase);
      const kdf = await newKdf({ ...this.opts.kdf, ...protection.kdf });
      return { kek: await deriveKey(protection.passphrase, kdf), header: { protection: "passphrase", kdf } };
    }
    const keyRef = newId("k", 16).slice(2);
    const master = await randomKey();
    if (protection.type === "keychain") {
      const keychain = await this.keychain();
      if (!keychain) {
        throw new VaultError("No usable OS keychain found (needs macOS, or Linux with secret-tool and a running Secret Service). Use a passphrase or a key file.", "keychain_unavailable", 400);
      }
      await keychain.set(`vault-${keyRef}`, b64(master));
      return { kek: master, header: { protection: "keychain", keyRef } };
    }
    writeFileAtomic(this.keyFilePath(keyRef), b64(master) + "\n", 0o600);
    this.warnKeyfile();
    return { kek: master, header: { protection: "keyfile", keyRef } };
  }

  /** Removes the stored key of a keychain/keyfile protection (best effort). */
  private async discardWrapping(old: Pick<VaultHeader, "protection" | "keyRef">): Promise<void> {
    if (!old.keyRef) return;
    try {
      if (old.protection === "keychain") await (await this.keychain())?.delete(`vault-${old.keyRef}`);
      else if (old.protection === "keyfile") rmSync(this.keyFilePath(old.keyRef), { force: true });
    } catch (err) {
      this.opts.warn?.(`Could not remove the previous vault key: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Replaces how the data key is protected (new passphrase, or a switch between passphrase, keychain
   * and key file). Records are not re-encrypted. The new key is stored before the header changes and
   * the old one is deleted after, so a crash at any point leaves the vault openable.
   */
  async changeProtection(next: NewProtection): Promise<void> {
    const dataKey = await this.requireKey();
    const wrapping = await this.createWrapping(next);
    let old: Pick<VaultHeader, "protection" | "keyRef"> | undefined;
    try {
      const wrappedKey = await seal(wrapping.kek, dataKey, wrappedKeyAd(wrapping.header));
      await this.mutate((draft) => {
        old = { protection: draft.header.protection, keyRef: draft.header.keyRef };
        const { kdf: _kdf, keyRef: _keyRef, ...rest } = draft.header;
        draft.header = { ...rest, ...wrapping.header, wrappedKey };
      });
    } catch (err) {
      await this.discardWrapping(wrapping.header);
      throw err;
    } finally {
      await wipe(wrapping.kek);
    }
    if (old) await this.discardWrapping(old);
  }

  /* ----------------------------------------------------------- file access */

  private readFile(): VaultFile {
    const file = this.opts.file;
    if (!existsSync(file)) throw new VaultError(`No vault at ${file}. Run: penny-cua vault init`, "not_initialized", 404);
    const st = statSync(file);
    if (this.cache && this.cache.mtimeMs === st.mtimeMs && this.cache.size === st.size) return this.cache.file;
    if ((st.mode & 0o077) !== 0 && !this.warnedMode) {
      this.warnedMode = true;
      this.opts.warn?.(`Vault file ${file} is accessible by other users; tightening to 0600`);
      chmodSync(file, 0o600);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new VaultError(`Vault file ${file} is not valid JSON (damaged). The previous version may be at ${file}.bak`, "corrupt");
    }
    const { file: parsed } = migrateVaultFile(raw, this.opts.migrations);
    this.cache = { file: parsed, mtimeMs: st.mtimeMs, size: st.size };
    return parsed;
  }

  private writeFile(file: VaultFile): void {
    const path = this.opts.file;
    if (existsSync(path)) writeFileAtomic(`${path}.bak`, readFileSync(path), 0o600);
    writeFileAtomic(path, JSON.stringify(file, null, 2) + "\n", 0o600);
    const st = statSync(path);
    this.cache = { file, mtimeMs: st.mtimeMs, size: st.size };
  }

  private sealManifest(key: Uint8Array, manifest: Manifest) {
    return seal(key, Buffer.from(JSON.stringify(manifest)), MANIFEST_AD);
  }

  /** Checks the manifest (record set and per-record digests) and authenticates every record. */
  private async verify(file: VaultFile, key: Uint8Array): Promise<Manifest> {
    const opened = await open(key, file.manifest, MANIFEST_AD);
    if (!opened) throw new VaultError("Vault manifest failed authentication: the file was modified or damaged", "corrupt");
    const manifest = manifestSchema.parse(JSON.parse(Buffer.from(opened).toString("utf8")));
    const ids = new Set(file.records.map((r) => r.id));
    if (ids.size !== file.records.length) throw new VaultError("Vault contains duplicate record ids", "corrupt");
    const expected = Object.keys(manifest.records);
    if (expected.length !== ids.size || expected.some((id) => !ids.has(id))) {
      throw new VaultError("Vault records were added or removed outside penny-cua (manifest mismatch). Restore vault.json.bak if this was not you.", "corrupt");
    }
    for (const rec of file.records) {
      if (manifest.records[rec.id] !== digest(rec)) throw new VaultError(`Vault record ${rec.id} was replaced or modified`, "corrupt");
      await this.readRecord(rec, key);
    }
    return manifest;
  }

  private async readRecord(sealed: SealedRecord, key: Uint8Array): Promise<SecretRecord> {
    const plain = await open(key, sealed, recordAd(sealed.id));
    if (!plain) throw new VaultError(`Vault record ${sealed.id} failed authentication: the file was modified or damaged`, "corrupt");
    try {
      return recordSchema.parse(JSON.parse(Buffer.from(plain).toString("utf8")));
    } catch {
      throw new VaultError(`Vault record ${sealed.id} is malformed`, "corrupt");
    } finally {
      await wipe(plain);
    }
  }

  private async sealRecord(id: string, record: SecretRecord, key: Uint8Array): Promise<SealedRecord> {
    const plain = Buffer.from(JSON.stringify(record));
    const sealed = await seal(key, plain, recordAd(id));
    plain.fill(0);
    return { id, ...sealed };
  }

  private async requireKey(): Promise<Uint8Array> {
    if (!this.dataKey) await this.unlock();
    if (!this.dataKey) throw new VaultError("Vault is locked", "locked", 401);
    return this.dataKey;
  }

  /** Serialises writers and re-reads the file so concurrent processes do not lose updates. */
  private mutate<T>(fn: (draft: Draft, key: Uint8Array) => Promise<T> | T): Promise<T> {
    const run = async (): Promise<T> => {
      const key = await this.requireKey();
      const file = this.readFile();
      const previous = await this.verify(file, key);
      const { records: sealedRecords, manifest: _manifest, ...header } = file;
      const draft: Draft = { header, records: new Map(sealedRecords.map((r) => [r.id, r])) };
      const result = await fn(draft, key);
      const records = [...draft.records.values()];
      const manifest = await this.sealManifest(key, { revision: previous.revision + 1, records: Object.fromEntries(records.map((r) => [r.id, digest(r)])) });
      this.writeFile({ ...draft.header, updatedAt: this.now().toISOString(), manifest, records });
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async snapshot(): Promise<{ key: Uint8Array; file: VaultFile }> {
    const key = await this.requireKey();
    return { key, file: this.readFile() };
  }

  /* --------------------------------------------------------------- records */

  private toPreview(id: string, rec: SecretRecord): SecretPreview {
    const hints: Record<string, string> = {};
    for (const [field, value] of Object.entries(rec.fields)) {
      const hint = hintFor(rec.kind, field, value);
      if (hint) hints[field] = hint;
    }
    return {
      id,
      kind: rec.kind,
      label: rec.label,
      ...(rec.site ? { site: rec.site } : {}),
      fields: Object.keys(rec.fields),
      hints,
      tags: rec.tags,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  private async find(id: string): Promise<SecretRecord> {
    const { key, file } = await this.snapshot();
    const sealed = file.records.find((r) => r.id === id);
    if (!sealed) throw new VaultError(`Secret ${id} not found`, "not_found", 404);
    return this.readRecord(sealed, key);
  }

  private register(rec: Pick<SecretRecord, "fields">): void {
    for (const [name, value] of Object.entries(rec.fields)) {
      if (PUBLIC_FIELDS.has(name)) continue;
      for (const r of this.redactors) r.add(value);
    }
  }

  async list(filter: { kind?: SecretKind; site?: string; query?: string } = {}): Promise<SecretPreview[]> {
    const { key, file } = await this.snapshot();
    const query = filter.query?.trim().toLowerCase();
    const out: SecretPreview[] = [];
    for (const sealed of file.records) {
      const rec = await this.readRecord(sealed, key);
      if (filter.kind && rec.kind !== filter.kind) continue;
      if (filter.site && !(rec.site && hostCovers(rec.site, filter.site))) continue;
      if (query && ![rec.label, rec.site ?? "", ...rec.tags].some((s) => s.toLowerCase().includes(query))) continue;
      out.push(this.toPreview(sealed.id, rec));
    }
    return out.sort((a, b) => a.label.localeCompare(b.label) || a.createdAt.localeCompare(b.createdAt));
  }

  async preview(id: string): Promise<SecretPreview | undefined> {
    try {
      return this.toPreview(id, await this.find(id));
    } catch (err) {
      if (err instanceof VaultError && err.reason === "not_found") return undefined;
      throw err;
    }
  }

  async add(input: SecretInput): Promise<SecretPreview> {
    const base = normalizeInput(input);
    const now = this.now().toISOString();
    const rec: SecretRecord = { ...base, createdAt: now, updatedAt: now };
    const id = newId("sec");
    await this.mutate(async (draft, key) => {
      draft.records.set(id, await this.sealRecord(id, rec, key));
    });
    this.register(rec);
    return this.toPreview(id, rec);
  }

  async update(id: string, patch: Partial<Omit<SecretInput, "kind">>): Promise<SecretPreview> {
    const rec = await this.mutate(async (draft, key) => {
      const sealed = draft.records.get(id);
      if (!sealed) throw new VaultError(`Secret ${id} not found`, "not_found", 404);
      const current = await this.readRecord(sealed, key);
      refuseCard(id, current);
      const fields = { ...current.fields };
      for (const [name, value] of Object.entries(patch.fields ?? {})) {
        if (value === "") delete fields[name];
        else fields[name] = value;
      }
      const site = patch.site === undefined ? current.site : patch.site;
      const base = normalizeInput({ kind: current.kind as SecretKind, label: patch.label ?? current.label, ...(site ? { site } : {}), fields, tags: patch.tags ?? current.tags });
      const next: SecretRecord = { ...base, createdAt: current.createdAt, updatedAt: this.now().toISOString() };
      draft.records.set(id, await this.sealRecord(id, next, key));
      return next;
    });
    this.register(rec);
    return this.toPreview(id, rec);
  }

  /** Deletes a record. A missing id returns false without rewriting the file (so vault.json.bak is kept). */
  async remove(id: string): Promise<boolean> {
    const { file } = await this.snapshot();
    if (!file.records.some((r) => r.id === id)) return false;
    return this.mutate((draft) => draft.records.delete(id));
  }

  async getField(id: string, field: string): Promise<string> {
    const rec = await this.find(id);
    refuseCard(id, rec);
    const value = rec.fields[field];
    if (value === undefined) throw new VaultError(`Secret "${rec.label}" has no field "${field}"`, "not_found", 404);
    return value;
  }

  async totp(id: string, field?: string): Promise<{ code: string; expiresInSec: number }> {
    const rec = await this.find(id);
    refuseCard(id, rec);
    const name = field ?? (rec.kind === "totp" ? "seed" : "totp");
    const value = rec.fields[name];
    if (value === undefined) throw new VaultError(`Secret "${rec.label}" has no TOTP seed (field "${name}")`, "not_found", 404);
    return generateTotp(parseTotpSecret(value), this.now().getTime());
  }

  generate(opts: GenerateOptions = {}): string {
    if (opts.passphrase) return generatePassphrase(opts.length === undefined ? {} : { words: opts.length });
    return generatePassword({ ...(opts.length === undefined ? {} : { length: opts.length }), symbols: opts.symbols ?? true });
  }

  async registerRedactions(redactor: Redactor): Promise<void> {
    this.redactors.add(redactor);
    const { key, file } = await this.snapshot();
    for (const sealed of file.records) this.register(await this.readRecord(sealed, key));
  }

  /* -------------------------------------------------------- export/import */

  /** Produces a self-contained export protected by its own passphrase (Argon2id + XChaCha20-Poly1305). */
  async exportEncrypted(passphrase: string): Promise<string> {
    assertPassphrase(passphrase);
    const { key, file } = await this.snapshot();
    const secrets = [];
    for (const sealed of file.records) secrets.push({ id: sealed.id, ...(await this.readRecord(sealed, key)) });
    const kdf = await newKdf(this.opts.kdf);
    const exportKey = await deriveKey(passphrase, kdf);
    const plain = Buffer.from(JSON.stringify({ exportedAt: this.now().toISOString(), secrets }));
    const sealed = await seal(exportKey, plain, EXPORT_AD);
    plain.fill(0);
    await wipe(exportKey);
    return JSON.stringify({ format: "penny-cua-export", version: 1, kdf, ...sealed }, null, 2) + "\n";
  }

  async importEncrypted(text: string, passphrase: string, opts: { overwrite?: boolean } = {}): Promise<ImportResult> {
    let parsed;
    try {
      parsed = exportFileSchema.parse(JSON.parse(text));
    } catch {
      throw new VaultError("Not a penny-cua export file", "invalid_input", 400);
    }
    const exportKey = await deriveKey(passphrase, parsed.kdf);
    const plain = await open(exportKey, parsed, EXPORT_AD);
    await wipe(exportKey);
    if (!plain) throw new VaultError("Wrong export passphrase, or the export file was modified", "bad_credentials", 401);
    const payload = exportPayloadSchema.parse(JSON.parse(Buffer.from(plain).toString("utf8")));
    await wipe(plain);
    const result: ImportResult = { added: 0, replaced: 0, skipped: 0, cards: 0 };
    await this.mutate(async (draft, key) => {
      for (const { id, ...rec } of payload.secrets) {
        if (rec.kind === "card") {
          result.cards += 1;
          continue;
        }
        const exists = draft.records.has(id);
        if (exists && !opts.overwrite) {
          result.skipped += 1;
          continue;
        }
        const checked = normalizeInput({ ...rec, kind: rec.kind as SecretKind });
        draft.records.set(id, await this.sealRecord(id, { ...checked, createdAt: rec.createdAt, updatedAt: rec.updatedAt }, key));
        result[exists ? "replaced" : "added"] += 1;
      }
    });
    for (const { fields } of payload.secrets) this.register({ fields });
    return result;
  }
}

/** Creates the file-backed vault. Nothing is read or decrypted until the first operation or unlock(). */
export function createVault(opts: VaultOptions): FileVault {
  return new FileVault(opts);
}
