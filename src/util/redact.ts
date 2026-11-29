import type { Redactor } from "../types.js";

const MIN_SECRET_LENGTH = 4;
const REDACTED = "[REDACTED]";

/**
 * Replaces registered secret values (and their base64 / URL-encoded / JSON-escaped forms)
 * with a marker. Longest values are replaced first so overlapping secrets redact cleanly.
 */
export class SecretRedactor implements Redactor {
  private values = new Set<string>();
  private sorted: string[] = [];

  add(secret: string): void {
    if (!secret || secret.length < MIN_SECRET_LENGTH) return;
    const forms = [
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret, "utf8").toString("base64"),
      Buffer.from(secret, "utf8").toString("base64url"),
      JSON.stringify(secret).slice(1, -1),
    ];
    let changed = false;
    for (const form of forms) {
      if (form.length >= MIN_SECRET_LENGTH && !this.values.has(form)) {
        this.values.add(form);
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
