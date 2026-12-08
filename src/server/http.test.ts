import { request, type IncomingHttpHeaders } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { connectClient, startTestServer, type TestServer } from "../../tests/server/harness.js";

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function raw(ts: TestServer, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string | string[] }): Promise<RawResponse> {
  const url = new URL(ts.url);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    for (const part of Array.isArray(opts.body) ? opts.body : opts.body !== undefined ? [opts.body] : []) req.write(part);
    req.end();
  });
}

const LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const mcpHeaders = (token?: string, extra: Record<string, string> = {}): Record<string, string> => ({
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  ...extra,
});
const post = (ts: TestServer, token?: string, extra: Record<string, string> = {}, body = LIST) => raw(ts, { method: "POST", path: "/mcp", headers: mcpHeaders(token, extra), body });

let ts: TestServer | undefined;
afterEach(async () => {
  await ts?.close();
  ts = undefined;
});

describe("authentication", () => {
  it("serves /healthz without auth and with a minimal body", async () => {
    ts = await startTestServer();
    const res = await raw(ts, { path: "/healthz" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
  });

  it("accepts a valid token and exposes security headers", async () => {
    ts = await startTestServer();
    const res = await post(ts, ts.token());
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).result.tools.length).toBeGreaterThan(0);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-request-id"]).toMatch(/^req_/);
  });

  it("rejects missing, malformed, unknown, revoked and expired tokens with 401 and a challenge", async () => {
    ts = await startTestServer();
    const revoked = ts.token("revoked");
    ts.tokens.revoke("revoked");
    const expired = ts.tokens.create({ name: "expired", ttlSec: 1 });
    await new Promise((r) => setTimeout(r, 1100));
    for (const token of [undefined, "garbage", `pcua_${"a".repeat(43)}`, revoked, expired.token]) {
      const res = await post(ts, token);
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toContain("Bearer");
      expect(res.body).not.toMatch(/stack|at .*\.ts/);
    }
  });

  it("supports rotation with a grace period over HTTP", async () => {
    ts = await startTestServer();
    const old = ts.tokens.create({ name: "hark" });
    const rotated = ts.tokens.rotate("hark", { graceSec: 1 });
    expect((await post(ts, old.token)).status).toBe(200);
    expect((await post(ts, rotated.token)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await post(ts, old.token)).status).toBe(401);
    expect((await post(ts, rotated.token)).status).toBe(200);
  });

  it("picks up a token created by the CLI while the daemon is running", async () => {
    ts = await startTestServer();
    const { TokenStore } = await import("./auth/tokens.js");
    const cliToken = new TokenStore(ts.paths.tokensFile, { defaultTtlDays: 1 }).create({ name: "cli" }).token;
    expect((await post(ts, cliToken)).status).toBe(200);
  });
});

describe("request validation", () => {
  it("only allows POST on /mcp", async () => {
    ts = await startTestServer();
    for (const method of ["GET", "DELETE"]) {
      const res = await raw(ts, { method, path: "/mcp", headers: { Authorization: `Bearer ${ts.token()}` } });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("POST");
    }
  });

  it("requires a JSON content type", async () => {
    ts = await startTestServer();
    const res = await raw(ts, { method: "POST", path: "/mcp", headers: mcpHeaders(ts.token(), { "Content-Type": "text/plain" }), body: LIST });
    expect(res.status).toBe(415);
  });

  it("returns a JSON-RPC parse error for invalid JSON", async () => {
    ts = await startTestServer();
    const res = await post(ts, ts.token(), {}, "{not json");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe(-32700);
  });

  it("caps the body size by Content-Length and while streaming (413)", async () => {
    ts = await startTestServer({ server: { maxBodyBytes: 1024 } });
    const token = ts.token();
    const declared = await post(ts, token, {}, "x".repeat(2048));
    expect(declared.status).toBe(413);
    const chunked = await raw(ts, { method: "POST", path: "/mcp", headers: mcpHeaders(token), body: ["x".repeat(800), "x".repeat(800)] }).catch(() => ({ status: 413 }));
    expect(chunked.status).toBe(413);
  });

  it("rejects over-long URLs and unknown routes without leaking details", async () => {
    ts = await startTestServer();
    expect((await raw(ts, { path: `/${"a".repeat(3000)}` })).status).toBe(414);
    const nf = await raw(ts, { path: "/nope" });
    expect(nf.status).toBe(404);
    expect(JSON.parse(nf.body)).toEqual({ error: "not_found" });
  });

  it("answers a request target that does not parse with 400, not a server error", async () => {
    ts = await startTestServer();
    const res = await raw(ts, { path: "//" });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: "bad_request" });
    expect((await raw(ts, { path: "/healthz" })).status).toBe(200);
  });

  it("answers 504 when a request exceeds the request timeout", async () => {
    ts = await startTestServer({ server: { requestTimeoutMs: 700 } });
    ts.engine.hangStart = true;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_task", arguments: { prompt: "hang" } } });
    const res = await post(ts, ts.token(), {}, body);
    expect(res.status).toBe(504);
    expect(JSON.parse(res.body).error).toBe("request_timeout");
  });
});

describe("DNS rebinding protection", () => {
  it("rejects unknown Host and Origin headers", async () => {
    ts = await startTestServer();
    const token = ts.token();
    expect((await post(ts, token, { Host: "evil.example.com" })).status).toBe(403);
    expect((await post(ts, token, { Origin: "https://evil.example.com" })).status).toBe(403);
    expect((await post(ts, token, { Origin: "null" })).status).toBe(403);
    expect((await post(ts, token, { Origin: "http://localhost:3000" })).status).toBe(200);
  });

  it("honors server.allowedHosts and publicUrl", async () => {
    ts = await startTestServer({ server: { allowedHosts: ["penny.example.com"], publicUrl: "https://tunnel.example.org" } });
    const token = ts.token();
    expect((await post(ts, token, { Host: "penny.example.com" })).status).toBe(200);
    expect((await post(ts, token, { Host: "tunnel.example.org" })).status).toBe(200);
    expect((await post(ts, token, { Host: "penny.example.com.evil.net" })).status).toBe(403);
  });
});

describe("rate limiting", () => {
  it("limits per IP with 429 + Retry-After", async () => {
    ts = await startTestServer({ server: { rateLimit: { windowSec: 60, max: 5 } } });
    const token = ts.token();
    const statuses: number[] = [];
    let last: RawResponse | undefined;
    for (let i = 0; i < 7; i++) {
      last = await post(ts, token);
      statuses.push(last.status);
    }
    expect(statuses.slice(0, 5).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(5)).toEqual([429, 429]);
    expect(Number(last?.headers["retry-after"])).toBeGreaterThan(0);
    expect(ts.audit.tail(50).some((r) => r.outcome === "rate_limited")).toBe(true);
  });

  it("ignores proxy headers when trustProxy is false", async () => {
    ts = await startTestServer({ server: { trustProxy: false, rateLimit: { windowSec: 60, max: 2 } } });
    const token = ts.token();
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await post(ts, token, { "CF-Connecting-IP": `198.51.100.${i + 1}`, "X-Forwarded-For": `203.0.113.${i + 1}` })).status);
    expect(results).toEqual([200, 200, 429, 429]);
  });

  it("by default trusts proxy headers from a loopback peer, so one tunnelled client cannot lock out the others", async () => {
    ts = await startTestServer({ server: { lockout: { maxFailures: 2, windowSec: 60, lockSec: 60 } } });
    for (let i = 0; i < 3; i++) await post(ts, "bad-token", { "CF-Connecting-IP": "198.51.100.66" });
    expect((await post(ts, "bad-token", { "CF-Connecting-IP": "198.51.100.66" })).status).toBe(429);
    expect((await post(ts, ts.token("legit"), { "CF-Connecting-IP": "198.51.100.7" })).status).toBe(200);
  });

  it("limits per token even when the IP differs (trustProxy)", async () => {
    ts = await startTestServer({ server: { trustProxy: true, rateLimit: { windowSec: 60, max: 3 } } });
    const noisy = ts.token("noisy");
    const quiet = ts.token("quiet");
    const results = [];
    for (let i = 0; i < 5; i++) results.push((await post(ts, noisy, { "CF-Connecting-IP": `198.51.100.${i + 1}` })).status);
    expect(results).toEqual([200, 200, 200, 429, 429]);
    expect((await post(ts, quiet, { "CF-Connecting-IP": "198.51.100.77" })).status).toBe(200);
  });

  it("uses the rightmost X-Forwarded-For entry and records the client IP when trustProxy is on", async () => {
    ts = await startTestServer({ server: { trustProxy: true } });
    const token = ts.token("proxied");
    expect((await post(ts, token, { "X-Forwarded-For": "6.6.6.6, 203.0.113.5" })).status).toBe(200);
    expect((await post(ts, "bad-token", { "CF-Connecting-IP": "198.51.100.9" })).status).toBe(401);
    const ips = ts.audit.tail(10).map((r) => r.ip);
    expect(ips).toContain("198.51.100.9");
    ts.tokens.flushUsage();
    expect(ts.tokens.list().find((t) => t.name === "proxied")?.lastIp).toBe("203.0.113.5");
  });
});

describe("failed-auth lockout", () => {
  it("locks an IP after repeated failures, even for valid tokens", async () => {
    ts = await startTestServer({ server: { lockout: { maxFailures: 3, windowSec: 60, lockSec: 60 } } });
    const valid = ts.token();
    for (let i = 0; i < 3; i++) expect((await post(ts, `pcua_${String(i).repeat(43)}`)).status).toBe(401);
    const locked = await post(ts, valid);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    expect(ts.audit.tail(50).some((r) => r.outcome === "locked_out")).toBe(true);
  });

  it("locks a token prefix across IPs (trustProxy)", async () => {
    ts = await startTestServer({ server: { trustProxy: true, lockout: { maxFailures: 3, windowSec: 60, lockSec: 60 } } });
    const valid = ts.token();
    const forged = valid.slice(0, 13) + "x".repeat(35);
    for (let i = 0; i < 3; i++) expect((await post(ts, forged, { "CF-Connecting-IP": `198.51.100.${i + 1}` })).status).toBe(401);
    expect((await post(ts, valid, { "CF-Connecting-IP": "198.51.100.200" })).status).toBe(429);
    const other = ts.token("other");
    expect((await post(ts, other, { "CF-Connecting-IP": "198.51.100.200" })).status).toBe(200);
  });
});

describe("secrets in logs and shutdown", () => {
  it("never writes bearer tokens to logs or the audit log", async () => {
    ts = await startTestServer();
    const good = ts.token("quiet");
    const bad = `pcua_${"Z".repeat(43)}`;
    await post(ts, good);
    await post(ts, bad);
    const { client, close } = await connectClient(ts.url, good);
    await client.callTool({ name: "start_task", arguments: { prompt: "do things" } });
    await close();
    const everything = ts.logs.join("\n") + JSON.stringify(ts.audit.tail(1000));
    for (const secret of [good, bad, good.slice(5), bad.slice(5)]) expect(everything).not.toContain(secret);
    expect(everything).not.toMatch(/Bearer /);
  });

  it("closes gracefully and stops accepting connections", async () => {
    const local = await startTestServer();
    expect((await post(local, local.token())).status).toBe(200);
    await local.server.close();
    await expect(raw(local, { path: "/healthz" })).rejects.toThrow();
    ts = undefined;
    const { rmSync } = await import("node:fs");
    rmSync(local.home, { recursive: true, force: true });
  });
});
