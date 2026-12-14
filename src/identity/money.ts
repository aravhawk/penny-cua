export interface Amount {
  value: number;
  /** ISO code when the text names one, from a symbol (first plausible) or a 3-letter code. */
  codes: string[];
}

const SYMBOLS: Record<string, string[]> = {
  "$": ["USD", "CAD", "AUD", "NZD", "SGD", "HKD", "MXN"],
  "€": ["EUR"],
  "£": ["GBP"],
  "¥": ["JPY", "CNY"],
  "₹": ["INR"],
  "₩": ["KRW"],
  "CHF": ["CHF"],
};

/** Parses "1,234.56", "1.234,56", "1 234,56" and "12" into a number. Returns undefined when not numeric. */
export function parseMoney(raw: string): number | undefined {
  const s = raw.replace(/[^\d.,\s]/g, "").trim().replace(/\s+/g, "");
  if (!/\d/.test(s)) return undefined;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let normalized: string;
  if (lastDot >= 0 && lastComma >= 0) {
    const decimal = lastDot > lastComma ? "." : ",";
    normalized = s.split(decimal === "." ? "," : ".").join("").replace(decimal, ".");
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? "." : ",";
    const parts = s.split(sep);
    const tail = parts[parts.length - 1] ?? "";
    normalized = parts.length > 2 || tail.length === 3 ? parts.join("") : parts.join(".");
  } else {
    normalized = s;
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : undefined;
}

/** Every price-looking amount in a snippet, in order of appearance. */
export function extractAmounts(text: string): Amount[] {
  // A space inside the number counts only as a thousands separator ("1 234,56"); otherwise "$49.99 2 items" would read as 49992.
  const re = /(?:(USD|EUR|GBP|CAD|AUD|NZD|JPY|CNY|INR|CHF|SGD|HKD|MXN|KRW)\s*|([$€£¥₹₩])\s*)?(\d{1,3}(?:[ \u00a0\u2009\u202f]\d{3})+(?!\d)(?:[.,]\d+)?|\d[\d.,]*\d|\d)(?:\s*(USD|EUR|GBP|CAD|AUD|NZD|JPY|CNY|INR|CHF|SGD|HKD|MXN|KRW))?/g;
  const out: Amount[] = [];
  for (const m of text.matchAll(re)) {
    const code = m[1] ?? m[4];
    const symbol = m[2];
    if (!code && !symbol) continue;
    const value = parseMoney(m[3] ?? "");
    if (value === undefined) continue;
    out.push({ value, codes: code ? [code] : (SYMBOLS[symbol ?? ""] ?? []) });
  }
  return out;
}

/** Allowed difference between the approved amount and the page total: 0.5% or one cent. */
export function tolerance(amount: number): number {
  return Math.max(0.01, amount * 0.005);
}
