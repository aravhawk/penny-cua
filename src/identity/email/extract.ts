export interface LinkCandidate {
  url: string;
  text: string;
  score: number;
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const CODE_KEYWORDS = /code|otp|pin|passcode|verification|verify|security|one[- ]?time|token|confirm|authenticat/i;
const CODE_TRAILERS = /^\s*(?:is|will|expires?|valid|to verify|to confirm|\(|-\s*do not share)/i;
const NOT_A_CODE_BEFORE = /(?:\$|€|£|#|order|invoice|tracking|ref(?:erence)?|phone|call|zip|ext|account number|amount|total)\s*:?\s*$/i;

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6]|table)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\n\s*\n+/g, "\n"),
  ).trim();
}

/** A numeric character reference as text; one outside Unicode (mail is untrusted) becomes U+FFFD instead of throwing. */
const codePoint = (n: number): string => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "\ufffd");

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, d: string) => codePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => codePoint(parseInt(h, 16)))
    // Last, so an escaped entity ("&amp;lt;") decodes once to "&lt;" and not twice to "<".
    .replace(/&amp;/g, "&");
}

/**
 * Finds likely verification codes (4-10 digits, also "123 456", "123-456" and "G-123456") in a mail body,
 * best candidate first. Ranking prefers digits right next to words like "code" or "verification" and
 * penalises years, amounts, order numbers and anything inside a URL.
 */
export function extractCodes(body: string): string[] {
  const text = body.replace(URL_RE, " ");
  const found = new Map<string, number>();
  const re = /(?<![\w.$@/#-])(?:[A-Z]{1,3}-)?(\d{3}[ -]\d{3,4}|\d{4,10})(?![\w@]|[.,]\d)/g;
  for (const m of text.matchAll(re)) {
    const digits = (m[1] ?? "").replace(/[ -]/g, "");
    if (digits.length < 4 || digits.length > 10) continue;
    const start = m.index ?? 0;
    const before = text.slice(Math.max(0, start - 70), start);
    const after = text.slice(start + m[0].length, start + m[0].length + 40);
    let score = digits.length === 6 ? 3 : digits.length === 4 || digits.length === 8 ? 1 : 0.5;
    if (CODE_KEYWORDS.test(before)) score += 10;
    if (CODE_KEYWORDS.test(after.slice(0, 20))) score += 2;
    if (CODE_TRAILERS.test(after)) score += 4;
    if (m[0].includes("-") && /^[A-Z]{1,3}-/.test(m[0])) score += 4;
    const lineStart = text.lastIndexOf("\n", start) + 1;
    const lineEnd = text.indexOf("\n", start);
    if (text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim() === m[0].trim()) score += 3;
    if (/^(19|20)\d\d$/.test(digits)) score -= 8;
    if (NOT_A_CODE_BEFORE.test(before)) score -= 10;
    if (/^\s*(?:%|usd|eur|gbp|\.\d)/i.test(after)) score -= 10;
    if (score > 0 && (found.get(digits) ?? -Infinity) < score) found.set(digits, score);
  }
  return [...found.entries()].sort((a, b) => b[1] - a[1]).map(([code]) => code);
}

const GOOD_LINK = /verif|confirm|activate|magic|sign[- ]?in|log[- ]?in|login|reset|token|auth|otp|code=|validate|complete|continue/i;
const BAD_LINK = /unsubscribe|privacy|terms|preferences|manage[-_]?notif|help|support|facebook|twitter|linkedin|instagram|youtube|\.(?:png|jpe?g|gif|svg|webp)(?:\?|$)|\/open\?|pixel|track(?:ing)?\/open|app-store|play\.google|apps\.apple/i;

function scoreLink(url: string, text: string): number {
  let score = 0;
  if (GOOD_LINK.test(text)) score += 8;
  if (GOOD_LINK.test(url)) score += 6;
  if (BAD_LINK.test(url) || BAD_LINK.test(text)) score -= 20;
  if (url.startsWith("https://")) score += 1;
  if (/[?&#/=][A-Za-z0-9_-]{20,}/.test(url)) score += 3;
  return score;
}

/** Candidate verification / magic links from HTML anchors and bare URLs in text, best first. */
export function extractLinks(opts: { html?: string; text?: string; contains?: string }): LinkCandidate[] {
  const byUrl = new Map<string, LinkCandidate>();
  const add = (rawUrl: string, anchorText: string) => {
    const url = decodeEntities(rawUrl).replace(/[.,;:!]+$/, "");
    if (!/^https?:\/\//i.test(url)) return;
    if (opts.contains && !url.toLowerCase().includes(opts.contains.toLowerCase())) return;
    const text = anchorText.replace(/\s+/g, " ").trim().slice(0, 80);
    const score = scoreLink(url, text);
    const existing = byUrl.get(url);
    if (!existing || existing.score < score) byUrl.set(url, { url, text, score });
  };
  if (opts.html) {
    for (const m of opts.html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) add(m[1] ?? "", htmlToText(m[2] ?? ""));
  }
  for (const m of (opts.text ?? "").matchAll(URL_RE)) add(m[0], "");
  return [...byUrl.values()].filter((l) => l.score > -10).sort((a, b) => b.score - a.score);
}

/** Plain text of a message body, falling back to the HTML part. */
export function bodyText(msg: { text: string; html?: string }): string {
  return msg.text.trim() ? msg.text : msg.html ? htmlToText(msg.html) : "";
}
