import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isIP } from "node:net";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "../config/schema.js";
import type { Paths } from "../config/paths.js";
import type { Engine, Redactor, Vault } from "../types.js";
import { errorMessage } from "../util/errors.js";
import { newId } from "../util/ids.js";
import type { Logger } from "../util/logger.js";
import { AuditLog } from "./auth/audit.js";
import { OAuthService, type OAuthResponse } from "./auth/oauth.js";
import { PairingStore } from "./auth/pairing.js";
import { FailureLockout, SlidingWindowLimiter } from "./auth/ratelimit.js";
import { TokenStore, type TokenInfo } from "./auth/tokens.js";
import { DEFAULT_WAIT_CAP_SEC, createMcpServer } from "./mcp.js";
import { HttpError, readBody } from "../util/http.js";

export interface StartServerOptions {
  config: Config;
  paths: Paths;
  engine: Engine;
  vault?: Vault;
  /** The daemon's shared redactor; vault values sent to the MCP vault tools are registered with it. */
  redactor?: Redactor;
  logger: Logger;
  /** Shared token registry; created from `paths.tokensFile` when omitted. */
  tokens?: TokenStore;
  audit?: AuditLog;
}

export interface RunningServer {
  /** Base URL the server listens on (not the public tunnel URL). The MCP endpoint is `${url}/mcp`. */
  url: string;
  /** Stop accepting connections, let in-flight requests finish (up to 10 s), flush state. */
  close(): Promise<void>;
}

const MAX_URL_LENGTH = 2048;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FORM_BYTES = 16 * 1024;
const SHUTDOWN_GRACE_MS = 10_000;
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function parseHostHeader(value: string): URL | undefined {
  try {
    return new URL(`http://${value}`);
  } catch {
    return undefined;
  }
}

/** Allowlist entries without a port match any port; entries with a port must match exactly. */
function createHostMatcher(config: Config["server"]): (hostWithPort: string | undefined) => boolean {
  const entries = [...LOOPBACK_HOSTS, ...config.allowedHosts];
  if (config.host && !["0.0.0.0", "::"].includes(config.host)) entries.push(config.host.includes(":") ? `[${config.host}]` : config.host);
  if (config.publicUrl) entries.push(new URL(config.publicUrl).host);
  const parsed = entries.map((e) => parseHostHeader(e.toLowerCase())).filter((u): u is URL => u !== undefined);
  return (value) => {
    if (!value) return false;
    const candidate = parseHostHeader(value.toLowerCase());
    if (!candidate) return false;
    return parsed.some((e) => (e.port ? e.host === candidate.host : e.hostname === candidate.hostname));
  };
}

function originHost(origin: string): string | undefined {
  try {
    return new URL(origin).host || undefined;
  } catch {
    return undefined;
  }
}

function normalizeIp(raw: string): string {
  return raw.startsWith("::ffff:") && isIP(raw.slice(7)) === 4 ? raw.slice(7) : raw;
}

const isLoopback = (ip: string): boolean => ip === "::1" || ip.startsWith("127.");

/** Proxy headers count when trustProxy is true, or with "auto" when the peer is this machine (a local tunnel such as cloudflared). */
function trustsProxy(req: IncomingMessage, trustProxy: boolean | "auto"): boolean {
  return trustProxy === true || (trustProxy === "auto" && isLoopback(normalizeIp(req.socket.remoteAddress ?? "")));
}

function clientIp(req: IncomingMessage, trustProxy: boolean | "auto"): string {
  if (trustsProxy(req, trustProxy)) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && isIP(cf.trim())) return normalizeIp(cf.trim());
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string") {
      const last = xff.split(",").pop()?.trim();
      if (last && isIP(last)) return normalizeIp(last);
    }
  }
  return normalizeIp(req.socket.remoteAddress ?? "unknown");
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1];
}

function isContentType(req: IncomingMessage, type: string): boolean {
  const header = req.headers["content-type"];
  return typeof header === "string" && header.split(";")[0]?.trim().toLowerCase() === type;
}

/**
 * Start the hardened HTTP front end: `/mcp` (MCP Streamable HTTP, stateless: a fresh MCP server per
 * request bound to the authenticated token, JSON responses, no sessions or sticky routing so it works
 * behind Cloudflare Tunnel and any load balancer), `/healthz`, and optional OAuth endpoints.
 */
export async function startServer(opts: StartServerOptions): Promise<RunningServer> {
  const { config, engine, vault, logger } = opts;
  const cfg = config.server;
  const tokens = opts.tokens ?? new TokenStore(opts.paths.tokensFile, { defaultTtlDays: cfg.tokenTtlDays });
  const audit = opts.audit ?? new AuditLog(opts.paths.auditLog);
  const hostAllowed = createHostMatcher(cfg);
  const ipLimiter = new SlidingWindowLimiter({ windowMs: cfg.rateLimit.windowSec * 1000, max: cfg.rateLimit.max });
  const tokenLimiter = new SlidingWindowLimiter({ windowMs: cfg.rateLimit.windowSec * 1000, max: cfg.rateLimit.max });
  const lockoutOpts = { maxFailures: cfg.lockout.maxFailures, windowMs: cfg.lockout.windowSec * 1000, lockMs: cfg.lockout.lockSec * 1000 };
  const ipLockout = new FailureLockout(lockoutOpts);
  const prefixLockout = new FailureLockout(lockoutOpts);
  const waitCapSec = Math.max(1, Math.min(DEFAULT_WAIT_CAP_SEC, Math.floor(cfg.requestTimeoutMs / 1000) - 5));
  const publicHttps = cfg.publicUrl?.startsWith("https:") ?? false;

  const oauth = cfg.oauth.enabled
    ? new OAuthService({
        tokens,
        pairing: new PairingStore(join(opts.paths.authDir, "pairing.json"), { ttlSec: cfg.oauth.pairingCodeTtlSec }),
        clientsFile: join(opts.paths.authDir, "oauth-clients.json"),
      })
    : undefined;
  if (oauth && !cfg.publicUrl) logger.warn("oauth is enabled without server.publicUrl; metadata URLs are derived from the Host header");

  try {
    const pruned = tokens.prune();
    if (pruned > 0) logger.info("pruned stale tokens", { count: pruned });
  } catch (err) {
    logger.warn("token prune failed", { error: errorMessage(err) });
  }

  const baseUrl = (req: IncomingMessage): string => {
    if (cfg.publicUrl) return cfg.publicUrl;
    const proto = trustsProxy(req, cfg.trustProxy) && req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    return `${proto}://${req.headers.host ?? "localhost"}`;
  };

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    if (res.headersSent) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload), ...headers });
    res.end(payload);
  };

  const sendOAuth = (res: ServerResponse, r: OAuthResponse): void => {
    if (r.html !== undefined) {
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
      // Under "no-referrer" browsers send "Origin: null" on the pairing form's POST, which the origin check rejects.
      // "same-origin" keeps the real origin on that same-origin POST and still sends nothing to other sites.
      res.setHeader("Referrer-Policy", "same-origin");
      res.writeHead(r.status, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(r.html), ...r.headers });
      res.end(r.html);
      return;
    }
    if (r.json !== undefined) return send(res, r.status, r.json, r.headers);
    res.writeHead(r.status, r.headers);
    res.end();
  };

  const rateLimited = (res: ServerResponse, retryAfterSec: number, error = "rate_limited"): void =>
    send(res, 429, { error, message: "Too many requests" }, { "Retry-After": String(retryAfterSec) });

  const handleMcp = async (req: IncomingMessage, res: ServerResponse, ctx: { ip: string; requestId: string; base: string }): Promise<void> => {
    if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed", message: "POST JSON-RPC to /mcp" }, { Allow: "POST" });

    const locked = ipLockout.lockedFor(ctx.ip);
    if (locked > 0) {
      audit.record({ client: "anonymous", ip: ctx.ip, action: "/mcp", outcome: "locked_out", requestId: ctx.requestId, detail: "ip" });
      return rateLimited(res, locked, "locked_out");
    }

    const presented = bearer(req);
    const challenge = `Bearer realm="penny-cua"${oauth ? `, resource_metadata="${ctx.base}/.well-known/oauth-protected-resource"` : ""}`;
    if (!presented) return send(res, 401, { error: "unauthorized", message: "Bearer token required" }, { "WWW-Authenticate": challenge });

    const prefix = /^pcu[ar]_[A-Za-z0-9_-]{8}/.exec(presented)?.[0];
    const prefixLocked = prefix ? prefixLockout.lockedFor(prefix) : 0;
    if (prefixLocked > 0) {
      audit.record({ client: "anonymous", ip: ctx.ip, action: "/mcp", outcome: "locked_out", requestId: ctx.requestId, detail: `token ${prefix}` });
      return rateLimited(res, prefixLocked, "locked_out");
    }

    const verified = tokens.verify(presented, { ip: ctx.ip });
    if (!verified.ok) {
      ipLockout.recordFailure(ctx.ip);
      if (prefix) prefixLockout.recordFailure(prefix);
      audit.record({ client: "anonymous", ip: ctx.ip, action: "/mcp", outcome: "denied", requestId: ctx.requestId, detail: `${verified.reason}${prefix ? ` ${prefix}` : ""}` });
      return send(res, 401, { error: "unauthorized", message: "Invalid or expired token" }, { "WWW-Authenticate": `${challenge}, error="invalid_token"` });
    }
    if (prefix) prefixLockout.reset(prefix);
    const token: TokenInfo = verified.token;

    const rate = tokenLimiter.hit(token.id);
    if (!rate.allowed) {
      audit.record({ client: token.name, ip: ctx.ip, action: "/mcp", outcome: "rate_limited", requestId: ctx.requestId, detail: "token" });
      return rateLimited(res, rate.retryAfterSec);
    }

    if (!isContentType(req, "application/json")) return send(res, 415, { error: "unsupported_media_type", message: "Content-Type must be application/json" });
    const raw = await readBody(req, cfg.maxBodyBytes);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }

    const mcp = createMcpServer({
      engine,
      vault,
      ...(opts.redactor ? { redactor: opts.redactor } : {}),
      audit,
      logger,
      principal: { id: token.id, name: token.name, scopes: token.scopes },
      ip: ctx.ip,
      requestId: ctx.requestId,
      waitCapSec,
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close().catch(() => undefined);
      void mcp.close().catch(() => undefined);
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const handleOAuth = async (req: IncomingMessage, res: ServerResponse, pathname: string, ctx: { ip: string; requestId: string; base: string }): Promise<boolean> => {
    if (!oauth) return false;
    const method = req.method ?? "GET";
    if (method === "GET" && (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp")) {
      sendOAuth(res, oauth.protectedResourceMetadata(ctx.base));
      return true;
    }
    if (method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
      sendOAuth(res, oauth.authorizationServerMetadata(ctx.base));
      return true;
    }
    if (method === "POST" && pathname === "/oauth/register") {
      if (!isContentType(req, "application/json")) throw new HttpError(415, "Content-Type must be application/json");
      let parsed: unknown;
      try {
        parsed = JSON.parse((await readBody(req, MAX_FORM_BYTES)).toString("utf8"));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, "invalid JSON");
      }
      sendOAuth(res, oauth.register(parsed));
      return true;
    }
    if (method === "GET" && pathname === "/oauth/authorize") {
      sendOAuth(res, oauth.authorizePage(new URL(req.url ?? "/", "http://x").searchParams, ctx.base));
      return true;
    }
    if (method === "POST" && (pathname === "/oauth/authorize" || pathname === "/oauth/token")) {
      if (!isContentType(req, "application/x-www-form-urlencoded")) throw new HttpError(415, "Content-Type must be application/x-www-form-urlencoded");
      const form = new URLSearchParams((await readBody(req, MAX_FORM_BYTES)).toString("utf8"));
      if (pathname === "/oauth/token") {
        sendOAuth(res, oauth.token(form));
        return true;
      }
      const locked = ipLockout.lockedFor(ctx.ip);
      if (locked > 0) {
        audit.record({ client: "anonymous", ip: ctx.ip, action: "/oauth/authorize", outcome: "locked_out", requestId: ctx.requestId });
        rateLimited(res, locked, "locked_out");
        return true;
      }
      const { response, failed } = oauth.authorizeSubmit(form, ctx.base);
      if (failed) ipLockout.recordFailure(ctx.ip);
      audit.record({ client: "anonymous", ip: ctx.ip, action: "/oauth/authorize", outcome: failed ? "denied" : response.status === 302 ? "ok" : "error", requestId: ctx.requestId, detail: failed ? "bad pairing code" : undefined });
      sendOAuth(res, response);
      return true;
    }
    return false;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const requestId = newId("req", 10);
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    if (publicHttps) res.setHeader("Strict-Transport-Security", "max-age=31536000");

    const timer = setTimeout(() => {
      if (res.headersSent) res.destroy();
      else send(res, 504, { error: "request_timeout", message: "Request timed out", request_id: requestId });
    }, cfg.requestTimeoutMs);
    timer.unref();
    res.on("close", () => clearTimeout(timer));

    try {
      const rawUrl = req.url ?? "/";
      if (rawUrl.length > MAX_URL_LENGTH) return send(res, 414, { error: "uri_too_long" });
      let url: URL;
      try {
        url = new URL(rawUrl, "http://x");
      } catch {
        // A request target like "//" does not parse: that is the client's mistake, not a server error.
        return send(res, 400, { error: "bad_request", message: "Malformed request URL" });
      }

      if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) return send(res, 200, { status: "ok" });

      if (!hostAllowed(req.headers.host)) return send(res, 403, { error: "forbidden", message: "Host not allowed (see server.allowedHosts)" });
      const origin = req.headers.origin;
      if (origin !== undefined && !hostAllowed(originHost(origin))) {
        return send(res, 403, { error: "forbidden", message: "Origin not allowed (see server.allowedHosts)" });
      }

      const ip = clientIp(req, cfg.trustProxy);
      const rate = ipLimiter.hit(ip);
      if (!rate.allowed) {
        audit.record({ client: "anonymous", ip, action: url.pathname, outcome: "rate_limited", requestId, detail: "ip" });
        return rateLimited(res, rate.retryAfterSec);
      }

      const ctx = { ip, requestId, base: baseUrl(req) };
      if (url.pathname === "/mcp") return await handleMcp(req, res, ctx);
      if (await handleOAuth(req, res, url.pathname, ctx)) return;
      send(res, 404, { error: "not_found" });
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 413) res.setHeader("Connection", "close");
        return send(res, err.status, { error: err.status === 413 ? "payload_too_large" : "bad_request", message: err.message });
      }
      logger.error("http request failed", { requestId, error: errorMessage(err) });
      send(res, 500, { error: "internal_error", request_id: requestId });
    }
  };

  const server: Server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    void handler(req, res);
  });
  server.requestTimeout = cfg.requestTimeoutMs;
  server.headersTimeout = Math.min(cfg.requestTimeoutMs, 30_000);
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
  const url = `http://${host}:${addr.port}`;
  logger.info("http server listening", { url, oauth: Boolean(oauth), trustProxy: cfg.trustProxy });

  return {
    url,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const force = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
      await closed;
      clearTimeout(force);
      try {
        tokens.flushUsage();
      } catch (err) {
        logger.warn("flushing token usage failed", { error: errorMessage(err) });
      }
      logger.info("http server stopped");
    },
  };
}
