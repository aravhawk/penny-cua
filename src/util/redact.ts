import { toUSVString } from "node:util";
import type { Redactor } from "../types.js";

const MIN_SECRET_LENGTH = 4;
const REDACTED = "[REDACTED]";

/**
 * Replaces registered secret values (and their base64 / URL-encoded / JSON-escaped forms)
 * with a marker. Longest values are replaced first so overlapping secrets redact cleanly.
 */
export class SecretRedactor implements Redactor {
  private values = new Set<string>();
  /** Each registered form (encoded or not) to the value it was registered as. */
  private readonly origins = new Map<string, string>();
  private sorted: string[] = [];

  add(secret: string): void {
    if (!secret || secret.length < MIN_SECRET_LENGTH) return;
    // A string clipped between surrogate halves cannot be passed to encodeURIComponent.
    const bytes = Buffer.from(secret, "utf8");
    const utf8 = toUSVString(secret);
    const forms = [
      secret,
      utf8,
      encodeURIComponent(utf8),
      bytes.toString("base64"),
      bytes.toString("base64url"),
      JSON.stringify(secret).slice(1, -1),
    ];
    let changed = false;
    for (const form of forms) {
      if (form.length >= MIN_SECRET_LENGTH && !this.values.has(form)) {
        this.values.add(form);
        this.origins.set(form, secret);
        changed = true;
      }
    }
    if (changed) this.sorted = [...this.values].sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    let out = text;
    for (const v of this.sorted) {
      if (out.includes(v)) out = out.split(v).join(REDACTED);
    }
    return out;
  }

  /** The values, as registered, any of whose forms occur in `text` (registering them again restores every form). */
  matches(text: string): string[] {
    const found = this.sorted.filter((v) => text.includes(v)).map((v) => this.origins.get(v) ?? v);
    return [...new Set(found)];
  }

  redactValue<T>(value: T): T {
    if (typeof value === "string") return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.redactValue(v)) as T;
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.redactValue(v);
      return out as T;
    }
    return value;
  }
}

/**
 * A recorded secret and, when it is a percent-encoded spelling (older records stored the form that matched rather
 * than the value registered), its decoded value, so registering both restores every form.
 */
export function recordedForms(value: string): string[] {
  try {
    const decoded = decodeURIComponent(value);
    return decoded === value ? [value] : [value, decoded];
  } catch {
    return [value];
  }
}

/**
 * The values `redacted` masked in `raw`: what stands where each `[REDACTED]` marker is, found by walking the
 * literal text between markers through `raw`. Adjacent markers come back as one value. Returns [] when `redacted`
 * is not a redaction of `raw`.
 */
export function maskedValues(raw: string, redacted: string): string[] {
  const pieces = redacted.split(REDACTED);
  if (pieces.length < 2) return [];
  const first = pieces[0] ?? "";
  if (!raw.startsWith(first)) return [];
  const values: string[] = [];
  let at = first.length;
  for (let i = 1; i < pieces.length; i++) {
    const piece = pieces[i] ?? "";
    const last = i === pieces.length - 1;
    if (!last && piece === "") continue;
    const end = last ? (raw.endsWith(piece) && raw.length - piece.length > at ? raw.length - piece.length : -1) : raw.indexOf(piece, at + 1);
    if (end < 0) return values;
    if (end > at) values.push(raw.slice(at, end));
    at = end + piece.length;
  }
  return values;
}
