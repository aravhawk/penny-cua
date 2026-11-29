import type { SecretKind } from "../types.js";

/** Fields whose stored value is public enough to keep out of the redactor. */
export const PUBLIC_FIELDS: ReadonlySet<string> = new Set(["url", "issuer", "service", "exp_month", "exp_year"]);

function maskText(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= 1 ? "*" : `${trimmed.charAt(0)}***`;
}

/** Masked hint for a field, or undefined when the field must show nothing (passwords, seeds, CVCs, ...). */
export function hintFor(kind: SecretKind, field: string, value: string): string | undefined {
  switch (field) {
    case "username":
    case "account": {
      const at = value.lastIndexOf("@");
      return at > 0 ? `${maskText(value.slice(0, at))}${value.slice(at)}` : maskText(value);
    }
    case "number":
      return kind === "card" && value.replace(/\D/g, "").length >= 4 ? `•••• ${value.replace(/\D/g, "").slice(-4)}` : undefined;
    case "url":
      try {
        return new URL(value).hostname;
      } catch {
        return undefined;
      }
    case "issuer":
    case "service":
      return value.slice(0, 40);
    case "name":
      return value
        .split(/\s+/)
        .filter(Boolean)
        .map(maskText)
        .join(" ");
    default:
      return undefined;
  }
}
