import { createHash, randomInt } from "node:crypto";
import { z } from "zod";
import { WatchedJsonFile } from "./watched-file.js";
import { scopeSchema, type Scope } from "./tokens.js";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

const fileSchema = z.object({
  version: z.literal(1),
  codes: z.array(z.object({ hash: z.string(), scopes: z.array(scopeSchema), expiresAt: z.string(), attempts: z.number().int() })),
});
type PairingFile = z.infer<typeof fileSchema>;

export interface PairingGrant {
  scopes: Scope[];
}

function normalize(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function hashCode(code: string): string {
  return createHash("sha256").update(normalize(code)).digest("hex");
}

/**
 * One-time pairing codes that gate the OAuth authorize step. The CLI (`penny-cua token pair`)
 * writes a hashed code to `paths.authDir/pairing.json`; the daemon consumes it. A code is single
 * use, short-lived, and burned after `maxAttempts` wrong guesses made while it was live.
 */
export class PairingStore {
  private readonly file: WatchedJsonFile<PairingFile>;

  constructor(
    path: string,
    private readonly opts: { ttlSec: number; maxAttempts?: number; now?: () => number },
  ) {
    this.file = new WatchedJsonFile<PairingFile>(path, (raw) => fileSchema.parse(raw), () => ({ version: 1, codes: [] }));
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Create a code shown to the operator as `XXXX-XXXX`. */
  create(scopes: readonly Scope[] = ["tasks"], ttlSec = this.opts.ttlSec): { code: string; expiresAt: string } {
    let raw = "";
    for (let i = 0; i < CODE_LENGTH; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
    const expiresAt = new Date(this.now() + ttlSec * 1000).toISOString();
    const now = this.now();
    this.file.update((draft) => {
      draft.codes = draft.codes.filter((c) => Date.parse(c.expiresAt) > now);
      draft.codes.push({ hash: hashCode(raw), scopes: [...scopes], expiresAt, attempts: 0 });
    });
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
  }

  /** Redeem a code. A wrong code counts as an attempt against every live code. */
  consume(code: string): PairingGrant | undefined {
    const now = this.now();
    const hash = hashCode(code);
    const maxAttempts = this.opts.maxAttempts ?? 5;
    return this.file.update((draft) => {
      draft.codes = draft.codes.filter((c) => Date.parse(c.expiresAt) > now);
      const idx = draft.codes.findIndex((c) => c.hash === hash);
      if (idx >= 0) {
        const [hit] = draft.codes.splice(idx, 1);
        return hit ? { scopes: hit.scopes } : undefined;
      }
      for (const c of draft.codes) c.attempts += 1;
      draft.codes = draft.codes.filter((c) => c.attempts < maxAttempts);
      return undefined;
    });
  }
}
