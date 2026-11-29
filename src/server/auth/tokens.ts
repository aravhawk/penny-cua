import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { WatchedJsonFile } from "./watched-file.js";
import { NotFoundError, InvalidInputError } from "../../util/errors.js";
import { sha256Hex } from "../../util/hash.js";

export const SCOPES = ["tasks", "vault:read", "vault:write", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

export const scopeSchema = z.enum(SCOPES);

/** `admin` grants every scope. */
export function hasScope(granted: readonly string[], needed: Scope): boolean {
  return granted.includes("admin") || granted.includes(needed);
}

export function parseScopes(input: string): Scope[] {
  const parts = input.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new InvalidInputError("at least one scope is required");
  const out: Scope[] = [];
  for (const p of parts) {
    const parsed = scopeSchema.safeParse(p);
    if (!parsed.success) throw new InvalidInputError(`unknown scope "${p}" (valid: ${SCOPES.join(", ")})`);
    if (!out.includes(parsed.data)) out.push(parsed.data);
  }
  return out;
}

/** `api`: operator-issued bearer. `access` / `refresh`: issued through the OAuth flow. */
export type TokenKind = "api" | "access" | "refresh";

const recordSchema = z.object({
  id: z.string(),
  name: z.string(),
  hash: z.string().length(64),
  scopes: z.array(scopeSchema),
  kind: z.enum(["api", "access", "refresh"]).default("api"),
  createdAt: z.string(),
  expiresAt: z.string().optional(),
  lastUsedAt: z.string().optional(),
  lastIp: z.string().optional(),
  revokedAt: z.string().optional(),
  oauthClientId: z.string().optional(),
});
const fileSchema = z.object({ version: z.literal(1), tokens: z.array(recordSchema) });
type TokenFile = z.infer<typeof fileSchema>;
type TokenRecord = z.infer<typeof recordSchema>;

/** A stored token minus its hash: safe to list, print and log. */
export type TokenInfo = Omit<TokenRecord, "hash">;

type VerifyFailure = "malformed" | "unknown" | "expired" | "revoked" | "wrong_kind";
export type VerifyResult = { ok: true; token: TokenInfo } | { ok: false; reason: VerifyFailure; prefix?: string };

const TOKEN_PATTERN = /^pcu[ar]_[A-Za-z0-9_-]{43}$/;
const ID_LENGTH = 13;
const USAGE_FLUSH_MS = 30_000;

export interface CreateTokenOptions {
  name: string;
  scopes?: readonly Scope[];
  kind?: TokenKind;
  /** Lifetime in days; 0 = never expires. Defaults to the store default (`api` only). */
  ttlDays?: number;
  /** Lifetime in seconds; wins over ttlDays (used for short-lived OAuth tokens). */
  ttlSec?: number;
  oauthClientId?: string;
}

export interface IssuedToken {
  /** The bearer secret. Shown once; only its SHA-256 is stored. */
  token: string;
  info: TokenInfo;
}

function toInfo(record: TokenRecord): TokenInfo {
  const { hash: _hash, ...info } = record;
  return info;
}

function isActive(r: Pick<TokenRecord, "revokedAt" | "expiresAt">, now: number): boolean {
  return !r.revokedAt && (!r.expiresAt || Date.parse(r.expiresAt) > now);
}

/**
 * Bearer-token registry persisted at `paths.tokensFile` (mode 0600). Tokens are 256-bit random
 * values formatted `pcua_<43 base64url>`; only a SHA-256 digest and the 13-character public id
 * (the token's own prefix) are stored. The file is re-read when another process (the CLI) edits it.
 */
export class TokenStore {
  private readonly file: WatchedJsonFile<TokenFile>;
  private pendingUsage = new Map<string, { at: string; ip?: string }>();
  private lastFlush = 0;

  constructor(
    path: string,
    private readonly opts: { defaultTtlDays: number; now?: () => number } = { defaultTtlDays: 90 },
  ) {
    this.file = new WatchedJsonFile<TokenFile>(path, (raw) => fileSchema.parse(raw), () => ({ version: 1, tokens: [] }));
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  create(options: CreateTokenOptions): IssuedToken {
    const name = options.name.trim();
    if (!name || name.length > 80) throw new InvalidInputError("token name must be 1-80 characters");
    const kind = options.kind ?? "api";
    const scopes: Scope[] = [...new Set(options.scopes ?? (["tasks"] as const))];
    const now = this.now();
    const ttlMs = options.ttlSec !== undefined ? options.ttlSec * 1000 : (options.ttlDays ?? this.opts.defaultTtlDays) * 86_400_000;
    const token = `${kind === "refresh" ? "pcur" : "pcua"}_${randomBytes(32).toString("base64url")}`;
    const record: TokenRecord = {
      id: token.slice(0, ID_LENGTH),
      name,
      hash: sha256Hex(token),
      scopes,
      kind,
      createdAt: new Date(now).toISOString(),
      ...(ttlMs > 0 ? { expiresAt: new Date(now + ttlMs).toISOString() } : {}),
      ...(options.oauthClientId ? { oauthClientId: options.oauthClientId } : {}),
    };
    this.file.update((draft) => {
      draft.tokens.push(record);
    });
    return { token, info: toInfo(record) };
  }

  /** All tokens, newest first. Never includes secrets or hashes. */
  list(): TokenInfo[] {
    this.flushUsage();
    return this.file
      .read()
      .tokens.map(toInfo)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Resolve by exact id or by name (every non-revoked token with that name). */
  find(idOrName: string): TokenInfo[] {
    const now = this.now();
    const all = this.list();
    const byId = all.filter((t) => t.id === idOrName);
    if (byId.length > 0) return byId;
    return all.filter((t) => t.name === idOrName && isActive(t, now));
  }

  /** Revoke by id or name; returns the revoked tokens. Throws NotFoundError when nothing matches. */
  revoke(idOrName: string): TokenInfo[] {
    const ids = new Set(this.find(idOrName).map((t) => t.id));
    if (ids.size === 0) throw new NotFoundError(`token "${idOrName}"`);
    const at = new Date(this.now()).toISOString();
    return this.file.update((draft) => {
      const out: TokenInfo[] = [];
      for (const r of draft.tokens) {
        if (!ids.has(r.id) || r.revokedAt) continue;
        r.revokedAt = at;
        out.push(toInfo(r));
      }
      return out;
    });
  }

  /**
   * Issue a replacement with the same name and scopes. The previous token stays valid for
   * `graceSec` seconds (never extended past its own expiry) so deployed clients can switch over.
   */
  rotate(idOrName: string, opts: { graceSec: number; ttlDays?: number }): IssuedToken & { previous: TokenInfo } {
    const now = this.now();
    const current = this.find(idOrName).filter((t) => isActive(t, now) && t.kind === "api");
    if (current.length === 0) throw new NotFoundError(`active api token "${idOrName}"`);
    if (current.length > 1) throw new InvalidInputError(`"${idOrName}" matches ${current.length} tokens; rotate by id`);
    const previous = current[0] as TokenInfo;
    const issued = this.create({ name: previous.name, scopes: previous.scopes, ttlDays: opts.ttlDays });
    const graceEnd = now + opts.graceSec * 1000;
    this.file.update((draft) => {
      const r = draft.tokens.find((x) => x.id === previous.id);
      if (!r) return;
      const existing = r.expiresAt ? Date.parse(r.expiresAt) : Infinity;
      r.expiresAt = new Date(Math.min(existing, graceEnd)).toISOString();
    });
    return { ...issued, previous };
  }

  /** Constant-time verification of a presented bearer token. Records last-used time and IP. */
  verify(presented: string, opts: { ip?: string; kind?: TokenKind } = {}): VerifyResult {
    if (!TOKEN_PATTERN.test(presented)) return { ok: false, reason: "malformed" };
    const prefix = presented.slice(0, ID_LENGTH);
    const digest = Buffer.from(sha256Hex(presented), "hex");
    const candidates = this.file.read().tokens.filter((t) => t.id === prefix);
    let match: TokenRecord | undefined;
    for (const c of candidates) {
      if (timingSafeEqual(digest, Buffer.from(c.hash, "hex"))) match = c;
    }
    if (!match) return { ok: false, reason: "unknown", prefix };
    if (match.revokedAt) return { ok: false, reason: "revoked", prefix };
    if (match.expiresAt && Date.parse(match.expiresAt) <= this.now()) return { ok: false, reason: "expired", prefix };
    if (opts.kind ? match.kind !== opts.kind : match.kind === "refresh") return { ok: false, reason: "wrong_kind", prefix };
    this.pendingUsage.set(match.id, { at: new Date(this.now()).toISOString(), ip: opts.ip });
    this.flushUsage(false);
    return { ok: true, token: toInfo(match) };
  }

  /** Persist buffered lastUsedAt/lastIp updates (rate-limited unless `force`). */
  flushUsage(force = true): void {
    if (this.pendingUsage.size === 0) return;
    if (!force && this.now() - this.lastFlush < USAGE_FLUSH_MS) return;
    const pending = this.pendingUsage;
    this.pendingUsage = new Map();
    this.lastFlush = this.now();
    this.file.update((draft) => {
      for (const r of draft.tokens) {
        const u = pending.get(r.id);
        if (!u) continue;
        r.lastUsedAt = u.at;
        if (u.ip) r.lastIp = u.ip;
      }
    });
  }

  /** Drop tokens that expired or were revoked more than `olderThanDays` ago. */
  prune(olderThanDays = 30): number {
    const cutoff = this.now() - olderThanDays * 86_400_000;
    return this.file.update((draft) => {
      const before = draft.tokens.length;
      draft.tokens = draft.tokens.filter((r) => {
        const end = r.revokedAt ?? r.expiresAt;
        return !end || Date.parse(end) > cutoff;
      });
      return before - draft.tokens.length;
    });
  }
}
