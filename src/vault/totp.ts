import { createHmac } from "node:crypto";
import { InvalidInputError } from "../util/errors.js";

export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";

export interface TotpParams {
  secret: Buffer;
  algorithm: TotpAlgorithm;
  /** 6 to 8 */
  digits: number;
  /** seconds */
  period: number;
  issuer?: string;
  account?: string;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const HASH: Record<TotpAlgorithm, string> = { SHA1: "sha1", SHA256: "sha256", SHA512: "sha512" };

/** RFC 4648 base32 decoder. Case-insensitive; ignores spaces, dashes and padding. */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s-]+/g, "").replace(/=+$/, "").toUpperCase();
  if (!clean) throw new InvalidInputError("TOTP secret is empty");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) throw new InvalidInputError("TOTP secret is not valid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function parseAlgorithm(raw: string | null): TotpAlgorithm {
  const alg = (raw ?? "SHA1").toUpperCase().replace("-", "");
  if (alg === "SHA1" || alg === "SHA256" || alg === "SHA512") return alg;
  throw new InvalidInputError(`Unsupported TOTP algorithm: ${raw}`);
}

function parseIntParam(raw: string | null, fallback: number, name: string, min: number, max: number): number {
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new InvalidInputError(`TOTP ${name} must be an integer in ${min}..${max}`);
  return n;
}

/** Accepts an otpauth://totp/... URI or a raw base32 seed (default SHA1, 6 digits, 30 s). */
export function parseTotpSecret(input: string): TotpParams {
  const text = input.trim();
  if (!/^otpauth:/i.test(text)) return { secret: base32Decode(text), algorithm: "SHA1", digits: 6, period: 30 };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new InvalidInputError("Invalid otpauth URI");
  }
  if (url.hostname.toLowerCase() !== "totp") throw new InvalidInputError("Only otpauth://totp URIs are supported");
  const q = url.searchParams;
  const secret = q.get("secret");
  if (!secret) throw new InvalidInputError("otpauth URI has no secret parameter");
  let label: string;
  try {
    label = decodeURIComponent(url.pathname.replace(/^\//, ""));
  } catch {
    throw new InvalidInputError("Invalid otpauth URI");
  }
  const sep = label.indexOf(":");
  const issuer = q.get("issuer") ?? (sep > 0 ? label.slice(0, sep).trim() : undefined);
  const account = (sep >= 0 ? label.slice(sep + 1) : label).trim() || undefined;
  return {
    secret: base32Decode(secret),
    algorithm: parseAlgorithm(q.get("algorithm")),
    digits: parseIntParam(q.get("digits"), 6, "digits", 6, 8),
    period: parseIntParam(q.get("period"), 30, "period", 1, 300),
    ...(issuer ? { issuer } : {}),
    ...(account ? { account } : {}),
  };
}

/** RFC 4226 HOTP. */
export function hotp(params: Pick<TotpParams, "secret" | "algorithm" | "digits">, counter: bigint): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const mac = createHmac(HASH[params.algorithm], params.secret).update(msg).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const bin = ((mac[offset] ?? 0) & 0x7f) * 2 ** 24 + ((mac[offset + 1] ?? 0) << 16) + ((mac[offset + 2] ?? 0) << 8) + (mac[offset + 3] ?? 0);
  return String(bin % 10 ** params.digits).padStart(params.digits, "0");
}

/** RFC 6238 TOTP for the given instant (epoch ms). `expiresInSec` is 1..period. */
export function generateTotp(params: TotpParams, nowMs: number = Date.now()): { code: string; expiresInSec: number } {
  const seconds = Math.floor(nowMs / 1000);
  return {
    code: hotp(params, BigInt(Math.floor(seconds / params.period))),
    expiresInSec: params.period - (seconds % params.period),
  };
}
