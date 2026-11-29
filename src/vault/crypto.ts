import sodium from "libsodium-wrappers-sumo";
import { VaultError } from "./errors.js";

export interface KdfParams {
  alg: "argon2id";
  /** base64 */
  salt: string;
  /** Argon2id passes. */
  opslimit: number;
  /** Argon2id memory in bytes. */
  memlimit: number;
}

export interface Sealed {
  /** base64, 24 bytes */
  nonce: string;
  /** base64 ciphertext || tag */
  ciphertext: string;
}

/** Interactive default sized for a Raspberry Pi 5: 64 MiB, 3 passes (~0.3-0.6 s). */
const DEFAULT_KDF = { opslimit: 3, memlimit: 64 * 1024 * 1024 } as const;

const KEY_BYTES = 32;
const MIN_OPSLIMIT = 1;
const MAX_OPSLIMIT = 20;
const MIN_MEMLIMIT = 8 * 1024 * 1024;
const MAX_MEMLIMIT = 1024 * 1024 * 1024;

let ready: Promise<typeof sodium> | undefined;

/** Lazily initialises libsodium (WASM, pure JS: no native build on arm64). */
function loadSodium(): Promise<typeof sodium> {
  ready ??= sodium.ready.then(() => sodium);
  return ready;
}

export async function randomKey(): Promise<Uint8Array> {
  return (await loadSodium()).randombytes_buf(KEY_BYTES);
}

export async function wipe(...buffers: (Uint8Array | undefined)[]): Promise<void> {
  const s = await loadSodium();
  for (const b of buffers) if (b) s.memzero(b);
}

function assertKdfBounds(opslimit: number, memlimit: number): void {
  if (!Number.isInteger(opslimit) || opslimit < MIN_OPSLIMIT || opslimit > MAX_OPSLIMIT) {
    throw new VaultError(`Argon2id passes must be an integer in ${MIN_OPSLIMIT}..${MAX_OPSLIMIT}`, "invalid_input", 400);
  }
  if (!Number.isInteger(memlimit) || memlimit < MIN_MEMLIMIT || memlimit > MAX_MEMLIMIT) {
    throw new VaultError(`Argon2id memory must be between ${MIN_MEMLIMIT >> 20} and ${MAX_MEMLIMIT >> 20} MiB`, "invalid_input", 400);
  }
}

export async function newKdf(opts: { opslimit?: number; memlimit?: number } = {}): Promise<KdfParams> {
  const s = await loadSodium();
  const opslimit = opts.opslimit ?? DEFAULT_KDF.opslimit;
  const memlimit = opts.memlimit ?? DEFAULT_KDF.memlimit;
  assertKdfBounds(opslimit, memlimit);
  return { alg: "argon2id", salt: b64(s.randombytes_buf(s.crypto_pwhash_SALTBYTES)), opslimit, memlimit };
}

/** Derives a 32-byte key-encryption key from a passphrase with Argon2id. */
export async function deriveKey(passphrase: string, kdf: KdfParams): Promise<Uint8Array> {
  const s = await loadSodium();
  assertKdfBounds(kdf.opslimit, kdf.memlimit);
  const salt = Buffer.from(kdf.salt, "base64");
  if (salt.length !== s.crypto_pwhash_SALTBYTES) throw new VaultError("Vault KDF salt has the wrong length", "corrupt");
  const normalized = passphrase.normalize("NFKC");
  return s.crypto_pwhash(KEY_BYTES, normalized, salt, kdf.opslimit, kdf.memlimit, s.crypto_pwhash_ALG_ARGON2ID13);
}

/** XChaCha20-Poly1305 with a random 192-bit nonce; `ad` is authenticated but not stored. */
export async function seal(key: Uint8Array, plaintext: Uint8Array, ad: string): Promise<Sealed> {
  const s = await loadSodium();
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ciphertext = s.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, ad, null, nonce, key);
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

/** Returns null when authentication fails (wrong key, tampering, wrong associated data). */
export async function open(key: Uint8Array, sealed: Sealed, ad: string): Promise<Uint8Array | null> {
  const s = await loadSodium();
  const nonce = Buffer.from(sealed.nonce, "base64");
  const ciphertext = Buffer.from(sealed.ciphertext, "base64");
  if (nonce.length !== s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES || ciphertext.length < s.crypto_aead_xchacha20poly1305_ietf_ABYTES) return null;
  try {
    return s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, ad, nonce, key);
  } catch {
    return null;
  }
}

export function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
