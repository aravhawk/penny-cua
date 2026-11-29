import { randomBytes } from "node:crypto";
import { InvalidInputError } from "../util/errors.js";
import { WORDLIST } from "./wordlist.js";

/** Symbols accepted by the vast majority of password forms (no quotes, backslash, brackets, spaces). */
export const SITE_FRIENDLY_SYMBOLS = "!@#$%^&*-_=+?";

/** The EFF list minus hyphenated entries (drop-down, felt-tip, t-shirt, yo-yo), so a separator never appears inside a word. */
export const PASSPHRASE_WORDS: readonly string[] = WORDLIST.filter((word) => /^[a-z]+$/.test(word));

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DIGITS = "0123456789";
const AMBIGUOUS = /[O0oIl1|]/g;

export interface PasswordOptions {
  /** 8..128, default 24 */
  length?: number;
  lower?: boolean;
  upper?: boolean;
  digits?: boolean;
  /** true = site-friendly set, false = none, string = custom set. Default true. */
  symbols?: boolean | string;
  /** Drop look-alike characters (O 0 o I l 1 |). */
  avoidAmbiguous?: boolean;
}

export interface PassphraseOptions {
  /** Number of words, 4..12, default 6 (~77 bits). */
  words?: number;
  separator?: string;
  /** Capitalise each word and end with two digits so common password policies accept it. Default true. */
  policyFriendly?: boolean;
}

/** Uniform integer in [0, max) from the OS CSPRNG using rejection sampling (no modulo bias). */
export function randomBelow(max: number): number {
  if (!Number.isInteger(max) || max <= 0 || max > 2 ** 32) throw new RangeError("max must be an integer in 1..2^32");
  const limit = Math.floor(2 ** 32 / max) * max;
  for (;;) {
    const r = randomBytes(4).readUInt32BE(0);
    if (r < limit) return r % max;
  }
}

function pick(chars: string): string {
  return chars[randomBelow(chars.length)] as string;
}

function shuffle(items: string[]): string[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1);
    [items[i], items[j]] = [items[j] as string, items[i] as string];
  }
  return items;
}

/** Random password guaranteed to contain at least one character of every enabled class. */
export function generatePassword(opts: PasswordOptions = {}): string {
  const length = opts.length ?? 24;
  if (!Number.isInteger(length) || length < 8 || length > 128) throw new InvalidInputError("Password length must be an integer in 8..128");
  const strip = (s: string) => (opts.avoidAmbiguous ? s.replace(AMBIGUOUS, "") : s);
  const symbolSet = opts.symbols === false ? "" : typeof opts.symbols === "string" ? opts.symbols : SITE_FRIENDLY_SYMBOLS;
  const classes = [
    opts.lower === false ? "" : strip(LOWER),
    opts.upper === false ? "" : strip(UPPER),
    opts.digits === false ? "" : strip(DIGITS),
    [...new Set(symbolSet)].join(""),
  ].filter((c) => c.length > 0);
  if (classes.length === 0) throw new InvalidInputError("At least one character class must be enabled");
  const all = classes.join("");
  const chars = classes.map(pick);
  while (chars.length < length) chars.push(pick(all));
  return shuffle(chars).join("");
}

export function generatePassphrase(opts: PassphraseOptions = {}): string {
  const count = opts.words ?? 6;
  if (!Number.isInteger(count) || count < 4 || count > 12) throw new InvalidInputError("Passphrase word count must be an integer in 4..12");
  const friendly = opts.policyFriendly ?? true;
  const words = Array.from({ length: count }, () => {
    const word = PASSPHRASE_WORDS[randomBelow(PASSPHRASE_WORDS.length)] as string;
    return friendly ? word.charAt(0).toUpperCase() + word.slice(1) : word;
  });
  const phrase = words.join(opts.separator ?? "-");
  return friendly ? `${phrase}${opts.separator ?? "-"}${randomBelow(100).toString().padStart(2, "0")}` : phrase;
}
