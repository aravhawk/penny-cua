import { z } from "zod";
import { VaultError } from "./errors.js";

/** On-disk format version. Bump together with an entry in MIGRATIONS. */
export const CURRENT_VERSION = 1;

const sealedSchema = z.object({ nonce: z.string(), ciphertext: z.string() });

const kdfSchema = z.object({
  alg: z.literal("argon2id"),
  salt: z.string(),
  opslimit: z.number().int(),
  memlimit: z.number().int(),
});

const protectionSchema = z.enum(["passphrase", "keychain", "keyfile"]);
export type Protection = z.infer<typeof protectionSchema>;

const sealedRecordSchema = sealedSchema.extend({ id: z.string().min(1) });
export type SealedRecord = z.infer<typeof sealedRecordSchema>;

/**
 * Vault file: a plaintext header describing how the data key is wrapped, plus AEAD-sealed records.
 * Record contents (kind, label, site, fields) are all inside the ciphertext; only ids are visible.
 */
const vaultFileSchema = z
  .object({
    version: z.literal(CURRENT_VERSION),
    protection: protectionSchema,
    kdf: kdfSchema.optional(),
    keyRef: z
      .string()
      .regex(/^[a-z0-9]{8,32}$/)
      .optional(),
    wrappedKey: sealedSchema,
    manifest: sealedSchema,
    records: z.array(sealedRecordSchema),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .refine((f) => (f.protection === "passphrase" ? f.kdf !== undefined : f.keyRef !== undefined), {
    message: "header is missing kdf (passphrase) or keyRef (keychain/keyfile)",
  });
export type VaultFile = z.infer<typeof vaultFileSchema>;
export type VaultHeader = Omit<VaultFile, "records" | "manifest">;

export const recordSchema = z.object({
  kind: z.enum(["login", "totp", "card", "api_key", "note", "generic"]),
  label: z.string(),
  site: z.string().optional(),
  fields: z.record(z.string(), z.string()),
  tags: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SecretRecord = z.infer<typeof recordSchema>;

export const manifestSchema = z.object({ revision: z.number().int(), records: z.record(z.string(), z.string()) });
export type Manifest = z.infer<typeof manifestSchema>;

export const exportFileSchema = z.object({
  format: z.literal("penny-cua-export"),
  version: z.literal(1),
  kdf: kdfSchema,
  nonce: z.string(),
  ciphertext: z.string(),
});

export const exportPayloadSchema = z.object({
  exportedAt: z.string(),
  secrets: z.array(recordSchema.extend({ id: z.string() })),
});

export type Migration = (file: Record<string, unknown>) => Record<string, unknown>;

/** Format upgrades keyed by the version they upgrade FROM. Empty while only v1 exists. */
const MIGRATIONS: Readonly<Record<number, Migration>> = {};

/** Upgrades an older vault file object to CURRENT_VERSION, then validates it. */
export function migrateVaultFile(raw: unknown, migrations: Readonly<Record<number, Migration>> = MIGRATIONS): { file: VaultFile; migrated: boolean } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new VaultError("Vault file is not a JSON object", "corrupt");
  let current = raw as Record<string, unknown>;
  const original = current["version"];
  if (typeof original !== "number" || !Number.isInteger(original) || original < 0) throw new VaultError("Vault file has no valid version", "corrupt");
  if (original > CURRENT_VERSION) {
    throw new VaultError(`Vault file is format v${original}; this penny-cua only understands up to v${CURRENT_VERSION}. Upgrade penny-cua.`, "unsupported_version");
  }
  let version = original;
  while (version < CURRENT_VERSION) {
    const step = migrations[version];
    if (!step) throw new VaultError(`No migration from vault format v${version}`, "unsupported_version");
    current = { ...step(current), version: version + 1 };
    version += 1;
  }
  const parsed = vaultFileSchema.safeParse(current);
  if (!parsed.success) throw new VaultError(`Vault file is malformed: ${parsed.error.issues[0]?.message ?? "invalid"}`, "corrupt");
  return { file: parsed.data, migrated: version !== original };
}

export const recordAd = (id: string): string => `penny-cua/vault/v1/record|${id}`;
export const MANIFEST_AD = "penny-cua/vault/v1/manifest";
export const EXPORT_AD = "penny-cua/export/v1";

/** Associated data binding the wrapped key to the protection method and KDF parameters. */
export function wrappedKeyAd(h: Pick<VaultHeader, "protection" | "kdf" | "keyRef">): string {
  const kdf = h.kdf ? `${h.kdf.salt}:${h.kdf.opslimit}:${h.kdf.memlimit}` : "";
  return `penny-cua/vault/v1/key|${h.protection}|${h.keyRef ?? ""}|${kdf}`;
}
