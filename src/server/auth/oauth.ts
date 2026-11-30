import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { WatchedJsonFile } from "./watched-file.js";
import { SCOPES, hasScope, scopeSchema, type Scope, type TokenStore } from "./tokens.js";
import type { PairingStore } from "./pairing.js";
import { newId } from "../../util/ids.js";
import { escapeHtml } from "../../util/text.js";

/** Transport-neutral response so the OAuth logic is testable without HTTP. */
export interface OAuthResponse {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
  html?: string;
}

const clientSchema = z.object({
  clientId: z.string(),
  name: z.string(),
  redirectUris: z.array(z.string()),
  createdAt: z.string(),
});
type OAuthClient = z.infer<typeof clientSchema>;
const clientsFileSchema = z.object({ version: z.literal(1), clients: z.array(clientSchema) });
type ClientsFile = z.infer<typeof clientsFileSchema>;

const registrationSchema = z.object({
  client_name: z.string().max(80).optional(),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(10),
  token_endpoint_auth_method: z.literal("none").optional(),
  grant_types: z.array(z.enum(["authorization_code", "refresh_token"])).optional(),
  response_types: z.array(z.literal("code")).optional(),
});

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scopes: Scope[];
  expiresAt: number;
}

interface AuthorizeParams {
  client: OAuthClient;
  redirectUri: string;
  challenge: string;
  state?: string;
  scopes?: Scope[];
}

/** Unauthenticated registration is capped; when full, the oldest client without live tokens makes room, so strangers cannot evict a connected client. */
const MAX_CLIENTS = 100;
const CODE_TTL_MS = 60_000;
const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "about:", "blob:"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isValidRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || BLOCKED_SCHEMES.has(u.protocol)) return false;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return true;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function oauthError(status: number, error: string, description?: string): OAuthResponse {
  return { status, headers: NO_STORE, json: { error, ...(description ? { error_description: description } : {}) } };
}

function page(title: string, body: string, status = 200): OAuthResponse {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem;color:#1a1a1a}input,button{font:inherit;padding:.6rem;width:100%;box-sizing:border-box;margin-top:.5rem}input{letter-spacing:.2em;text-transform:uppercase}button{cursor:pointer}.err{color:#b00020}code{background:#eee;padding:0 .25rem}</style></head><body>${body}</body></html>`;
  return { status, html };
}

export interface OAuthServiceOptions {
  tokens: TokenStore;
  pairing: PairingStore;
  /** JSON file where dynamically registered clients persist. */
  clientsFile: string;
  accessTtlSec?: number;
  refreshTtlDays?: number;
  now?: () => number;
}

/**
 * Minimal OAuth 2.1 authorization server for MCP clients that insist on OAuth (for example
 * Claude custom connectors): public clients only, authorization-code with PKCE (S256), RFC 7591
 * dynamic registration, refresh-token rotation. The authorize step is gated by a one-time pairing
 * code the operator mints locally; issued tokens live in the regular hashed TokenStore.
 */
export class OAuthService {
  private readonly clients: WatchedJsonFile<ClientsFile>;
  private readonly codes = new Map<string, PendingCode>();
  private readonly accessTtlSec: number;
  private readonly refreshTtlDays: number;

  constructor(private readonly opts: OAuthServiceOptions) {
    this.clients = new WatchedJsonFile<ClientsFile>(
      opts.clientsFile,
      (raw) => clientsFileSchema.parse(raw),
      () => ({ version: 1, clients: [] }),
    );
    this.accessTtlSec = opts.accessTtlSec ?? 3600;
    this.refreshTtlDays = opts.refreshTtlDays ?? 30;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  protectedResourceMetadata(base: string): OAuthResponse {
    return {
      status: 200,
      json: { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"], scopes_supported: SCOPES },
    };
  }

  authorizationServerMetadata(base: string): OAuthResponse {
    return {
      status: 200,
      json: {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: SCOPES,
      },
    };
  }

  register(body: unknown): OAuthResponse {
    const parsed = registrationSchema.safeParse(body);
    if (!parsed.success) return oauthError(400, "invalid_client_metadata", "expected redirect_uris and token_endpoint_auth_method \"none\"");
    const { redirect_uris, client_name } = parsed.data;
    if (!redirect_uris.every(isValidRedirectUri)) return oauthError(400, "invalid_redirect_uri", "redirect URIs must be https, loopback http, or a custom scheme, without fragments");
    const client: OAuthClient = {
      clientId: newId("mcpc", 20),
      name: (client_name ?? "mcp-client").replace(/\p{Cc}/gu, "").trim().slice(0, 60) || "mcp-client",
      redirectUris: redirect_uris,
      createdAt: new Date(this.now()).toISOString(),
    };
    const now = this.now();
    const inUse = new Set(this.opts.tokens.list().flatMap((t) => (t.oauthClientId && !t.revokedAt && (!t.expiresAt || Date.parse(t.expiresAt) > now) ? [t.oauthClientId] : [])));
    const registered = this.clients.update((draft) => {
      if (draft.clients.length >= MAX_CLIENTS) {
        const idle = draft.clients.findIndex((c) => !inUse.has(c.clientId));
        if (idle < 0) return false;
        draft.clients.splice(idle, 1);
      }
      draft.clients.push(client);
      return true;
    });
    if (!registered) return oauthError(503, "temporarily_unavailable", "too many registered clients; revoke unused ones with penny-cua token revoke");
    return {
      status: 201,
      headers: NO_STORE,
      json: {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(this.now() / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    };
  }

  private parseAuthorize(q: URLSearchParams, base: string): AuthorizeParams | OAuthResponse {
    const client = this.clients.read().clients.find((c) => c.clientId === q.get("client_id"));
    const redirectUri = q.get("redirect_uri");
    if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
      return page("Authorization error", "<h1>Authorization error</h1><p class=\"err\">Unknown client or redirect URI. Re-add the connector in your MCP client.</p>", 400);
    }
    const state = q.get("state") ?? undefined;
    const fail = (error: string, description: string): OAuthResponse => this.redirect(redirectUri, { error, error_description: description, state });
    if (q.get("response_type") !== "code") return fail("unsupported_response_type", "only response_type=code is supported");
    const challenge = q.get("code_challenge");
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || q.get("code_challenge_method") !== "S256") {
      return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
    }
    const resource = q.get("resource");
    if (resource && resource !== `${base}/mcp` && resource !== base) return fail("invalid_target", "unknown resource");
    const scopes = (q.get("scope") ?? "")
      .split(/[\s,]+/)
      .filter(Boolean)
      .flatMap((s) => {
        const parsed = scopeSchema.safeParse(s);
        return parsed.success ? [parsed.data] : [];
      });
    return { client, redirectUri, challenge, state, scopes: scopes.length > 0 ? scopes : undefined };
  }

  private redirect(uri: string, params: Record<string, string | undefined>): OAuthResponse {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    return { status: 302, headers: { Location: u.toString(), "Cache-Control": "no-store" } };
  }

  private form(q: URLSearchParams, clientName: string, error?: string): OAuthResponse {
    const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
      .map((k) => (q.has(k) ? `<input type="hidden" name="${k}" value="${escapeHtml(q.get(k) ?? "")}">` : ""))
      .join("");
    return page(
      "Pair with penny-cua",
      `<h1>Pair with penny-cua</h1><p><strong>${escapeHtml(clientName)}</strong> wants to control this computer-use agent.</p><p>Run <code>penny-cua token pair</code> on the host and enter the code it prints.</p>${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}<form method="post" action="/oauth/authorize" autocomplete="off">${hidden}<input name="pairing_code" placeholder="XXXX-XXXX" maxlength="12" autofocus required><button type="submit">Authorize</button></form>`,
      error ? 403 : 200,
    );
  }

  authorizePage(query: URLSearchParams, base: string): OAuthResponse {
    const parsed = this.parseAuthorize(query, base);
    if ("status" in parsed) return parsed;
    return this.form(query, parsed.client.name);
  }

  /** `failed` is true when the pairing code was wrong, so the caller can feed its lockout. */
  authorizeSubmit(form: URLSearchParams, base: string): { response: OAuthResponse; failed: boolean } {
    const parsed = this.parseAuthorize(form, base);
    if ("status" in parsed) return { response: parsed, failed: false };
    const grant = this.opts.pairing.consume(form.get("pairing_code") ?? "");
    if (!grant) return { response: this.form(form, parsed.client.name, "That pairing code is invalid or expired."), failed: true };
    const scopes = parsed.scopes ? parsed.scopes.filter((s) => hasScope(grant.scopes, s)) : grant.scopes;
    if (scopes.length === 0) return { response: this.redirect(parsed.redirectUri, { error: "invalid_scope", state: parsed.state }), failed: false };
    const code = randomBytes(32).toString("base64url");
    const now = this.now();
    for (const [k, v] of this.codes) if (v.expiresAt <= now) this.codes.delete(k);
    this.codes.set(sha256Hex(code), {
      clientId: parsed.client.clientId,
      redirectUri: parsed.redirectUri,
      challenge: parsed.challenge,
      scopes,
      expiresAt: now + CODE_TTL_MS,
    });
    return { response: this.redirect(parsed.redirectUri, { code, state: parsed.state }), failed: false };
  }

  token(form: URLSearchParams): OAuthResponse {
    const clientId = form.get("client_id") ?? "";
    const client = this.clients.read().clients.find((c) => c.clientId === clientId);
    if (!client) return oauthError(401, "invalid_client", "unknown client_id");
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") return this.exchangeCode(form, client);
    if (grantType === "refresh_token") return this.refresh(form, client);
    return oauthError(400, "unsupported_grant_type");
  }

  private exchangeCode(form: URLSearchParams, client: OAuthClient): OAuthResponse {
    const code = form.get("code") ?? "";
    const key = sha256Hex(code);
    const pending = this.codes.get(key);
    this.codes.delete(key);
    if (!pending || pending.expiresAt <= this.now() || pending.clientId !== client.clientId || pending.redirectUri !== form.get("redirect_uri")) {
      return oauthError(400, "invalid_grant", "authorization code is invalid, expired or already used");
    }
    const verifier = form.get("code_verifier") ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError(400, "invalid_grant", "invalid code_verifier");
    const computed = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
    const expected = Buffer.from(pending.challenge);
    if (computed.length !== expected.length || !timingSafeEqual(computed, expected)) return oauthError(400, "invalid_grant", "PKCE verification failed");
    return this.issue(client, pending.scopes);
  }

  private refresh(form: URLSearchParams, client: OAuthClient): OAuthResponse {
    const verified = this.opts.tokens.verify(form.get("refresh_token") ?? "", { kind: "refresh" });
    if (!verified.ok || verified.token.oauthClientId !== client.clientId) return oauthError(400, "invalid_grant", "refresh token is invalid or expired");
    this.opts.tokens.revoke(verified.token.id);
    return this.issue(client, verified.token.scopes);
  }

  private issue(client: OAuthClient, scopes: Scope[]): OAuthResponse {
    const name = `oauth:${client.name}`;
    const access = this.opts.tokens.create({ name, scopes, kind: "access", ttlSec: this.accessTtlSec, oauthClientId: client.clientId });
    const refresh = this.opts.tokens.create({ name, scopes, kind: "refresh", ttlDays: this.refreshTtlDays, oauthClientId: client.clientId });
    return {
      status: 200,
      headers: NO_STORE,
      json: { access_token: access.token, token_type: "Bearer", expires_in: this.accessTtlSec, refresh_token: refresh.token, scope: scopes.join(" ") },
    };
  }
}
