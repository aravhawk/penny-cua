import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectClient, jsonOf, startTestServer, type TestServer } from "../../../tests/server/harness.js";
import { PairingStore } from "./pairing.js";
import { OAuthService, isValidRedirectUri } from "./oauth.js";
import { TokenStore } from "./tokens.js";

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let ts: TestServer;
let pairing: PairingStore;

beforeEach(async () => {
  ts = await startTestServer({ server: { oauth: { enabled: true, pairingCodeTtlSec: 300 }, lockout: { maxFailures: 3, windowSec: 60, lockSec: 60 } } });
  pairing = new PairingStore(join(ts.paths.authDir, "pairing.json"), { ttlSec: 300 });
});
afterEach(() => ts.close());

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

const form = (data: Record<string, string>) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(data).toString(), redirect: "manual" as const });

async function register(): Promise<string> {
  const res = await fetch(`${ts.url}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string; client_name: string; token_endpoint_auth_method: string };
  expect(body.token_endpoint_auth_method).toBe("none");
  return body.client_id;
}

function authorizeParams(clientId: string, challenge: string, extra: Record<string, string> = {}): Record<string, string> {
  return { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", ...extra };
}

async function authorize(clientId: string, challenge: string, code: string, extra: Record<string, string> = {}): Promise<Response> {
  return fetch(`${ts.url}/oauth/authorize`, form({ ...authorizeParams(clientId, challenge, extra), pairing_code: code }));
}

async function obtainCode(scopes: Array<"tasks" | "vault:read" | "admin"> = ["tasks"]): Promise<{ clientId: string; verifier: string; code: string }> {
  const clientId = await register();
  const { verifier, challenge } = pkce();
  const res = await authorize(clientId, challenge, pairing.create(scopes).code);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe(REDIRECT);
  expect(location.searchParams.get("state")).toBe("xyz");
  return { clientId, verifier, code: location.searchParams.get("code") ?? "" };
}

const exchange = (clientId: string, code: string, verifier: string) =>
  fetch(`${ts.url}/oauth/token`, form({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier }));

describe("dynamic registration cap", () => {
  it("evicts idle clients first, so a flood of registrations cannot drop a connected one", () => {
    const dir = mkdtempSync(join(tmpdir(), "penny-oauth-"));
    try {
      const tokens = new TokenStore(join(dir, "tokens.json"));
      const service = new OAuthService({ tokens, pairing: new PairingStore(join(dir, "pairing.json"), { ttlSec: 300 }), clientsFile: join(dir, "clients.json") });
      const reg = () => service.register({ client_name: "x", redirect_uris: [REDIRECT] });
      const connected = (reg().json as { client_id: string }).client_id;
      tokens.create({ name: "oauth:x", kind: "access", ttlSec: 3600, oauthClientId: connected });
      for (let i = 0; i < 150; i++) expect(reg().status).toBe(201);
      const ids = (JSON.parse(readFileSync(join(dir, "clients.json"), "utf8")) as { clients: Array<{ clientId: string }> }).clients.map((c) => c.clientId);
      expect(ids).toHaveLength(100);
      expect(ids).toContain(connected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("metadata", () => {
  it("publishes RFC 9728 and RFC 8414 documents", async () => {
    const prm = (await (await fetch(`${ts.url}/.well-known/oauth-protected-resource`)).json()) as { resource: string; authorization_servers: string[] };
    expect(prm.resource).toBe(`${ts.url}/mcp`);
    expect(prm.authorization_servers).toHaveLength(1);
    const as = (await (await fetch(`${ts.url}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as["code_challenge_methods_supported"]).toEqual(["S256"]);
    expect(as["token_endpoint"]).toBe(`${ts.url}/oauth/token`);
    expect(as["registration_endpoint"]).toBe(`${ts.url}/oauth/register`);
  });

  it("points 401 challenges at the resource metadata", async () => {
    const res = await fetch(`${ts.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${ts.url}/.well-known/oauth-protected-resource"`);
  });

  it("is not served when OAuth is disabled", async () => {
    const plain = await startTestServer();
    try {
      expect((await fetch(`${plain.url}/.well-known/oauth-authorization-server`)).status).toBe(404);
      expect((await fetch(`${plain.url}/oauth/register`, { method: "POST" })).status).toBe(404);
    } finally {
      await plain.close();
    }
  });
});

describe("registration", () => {
  it("rejects unsafe redirect URIs and confidential-client methods", async () => {
    for (const body of [
      { redirect_uris: ["javascript:alert(1)"] },
      { redirect_uris: ["http://evil.example.com/cb"] },
      { redirect_uris: ["https://ok.example.com/cb#frag"] },
      { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" },
      {},
    ]) {
      const res = await fetch(`${ts.url}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
  });

  it("validates redirect URIs", () => {
    expect(isValidRedirectUri("https://claude.ai/cb")).toBe(true);
    expect(isValidRedirectUri("http://127.0.0.1:3118/cb")).toBe(true);
    expect(isValidRedirectUri("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(true);
    expect(isValidRedirectUri("http://example.com/cb")).toBe(false);
    expect(isValidRedirectUri("not a url")).toBe(false);
  });
});

describe("authorization code + PKCE with a pairing code", () => {
  it("renders the authorize page with the pairing form and no secrets", async () => {
    const clientId = await register();
    const res = await fetch(`${ts.url}/oauth/authorize?${new URLSearchParams(authorizeParams(clientId, pkce().challenge))}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("pairing_code");
    expect(html).toContain("Claude");
  });

  it("lets a browser submit the pairing form: the page keeps its origin on the POST, and Origin: null stays refused", async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const page = await fetch(`${ts.url}/oauth/authorize?${new URLSearchParams(authorizeParams(clientId, challenge))}`);
    // Under "no-referrer" a browser sends "Origin: null" on the form POST, which the origin check rejects.
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const submit = (origin: string, code: string) => {
      const init = form({ ...authorizeParams(clientId, challenge), pairing_code: code });
      return fetch(`${ts.url}/oauth/authorize`, { ...init, headers: { ...init.headers, Origin: origin } });
    };
    expect((await submit("null", pairing.create(["tasks"]).code)).status).toBe(403);
    const ok = await submit(new URL(ts.url).origin, pairing.create(["tasks"]).code);
    expect(ok.status).toBe(302);
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("completes the full flow and the access token works against /mcp with the paired scopes", async () => {
    const { clientId, verifier, code } = await obtainCode(["tasks"]);
    const res = await exchange(clientId, code, verifier);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const tokens = (await res.json()) as { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "tasks" });
    expect(tokens.access_token).toMatch(/^pcua_/);
    expect(tokens.refresh_token).toMatch(/^pcur_/);

    const { client, close } = await connectClient(ts.url, tokens.access_token);
    const started = jsonOf(await client.callTool({ name: "start_task", arguments: { prompt: "via oauth" } }));
    expect(ts.engine.tasks.get(started.id)?.clientId).toBe("oauth:Claude");
    expect((await client.listTools()).tools.some((t) => t.name.startsWith("vault_"))).toBe(false);
    await close();

    const stored = JSON.stringify(ts.tokens.list());
    expect(stored).not.toContain(tokens.access_token.slice(5));
    expect(stored).not.toContain(tokens.refresh_token.slice(5));
  });

  it("rotates refresh tokens and rejects reuse of the old one", async () => {
    const { clientId, verifier, code } = await obtainCode();
    const first = (await (await exchange(clientId, code, verifier)).json()) as { refresh_token: string };
    const refreshed = await fetch(`${ts.url}/oauth/token`, form({ grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token }));
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const reuse = await fetch(`${ts.url}/oauth/token`, form({ grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token }));
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await fetch(`${ts.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${second.refresh_token}` }, body: "{}" })).status).toBe(401);
  });

  it("rejects a wrong PKCE verifier, a reused code, and a mismatched redirect_uri", async () => {
    const a = await obtainCode();
    expect((await exchange(a.clientId, a.code, randomBytes(32).toString("base64url"))).status).toBe(400);
    expect((await exchange(a.clientId, a.code, a.verifier)).status).toBe(400);

    const b = await obtainCode();
    const wrongRedirect = await fetch(`${ts.url}/oauth/token`, form({ grant_type: "authorization_code", client_id: b.clientId, code: b.code, redirect_uri: "https://evil.example.com/cb", code_verifier: b.verifier }));
    expect(wrongRedirect.status).toBe(400);
  });

  it("requires S256 PKCE and a registered redirect URI", async () => {
    const clientId = await register();
    const plain = await fetch(`${ts.url}/oauth/authorize?${new URLSearchParams(authorizeParams(clientId, "plain-challenge", { code_challenge_method: "plain" }))}`, { redirect: "manual" });
    expect(plain.status).toBe(302);
    expect(new URL(plain.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_request");
    const badRedirect = await fetch(`${ts.url}/oauth/authorize?${new URLSearchParams({ ...authorizeParams(clientId, pkce().challenge), redirect_uri: "https://evil.example.com/cb" })}`, { redirect: "manual" });
    expect(badRedirect.status).toBe(400);
  });

  it("refuses a wrong pairing code, re-renders the form, and locks the IP after repeated failures", async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const valid = pairing.create();
    for (let i = 0; i < 3; i++) {
      const res = await authorize(clientId, challenge, "AAAA-AAAA");
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("invalid or expired");
    }
    const locked = await authorize(clientId, challenge, valid.code);
    expect(locked.status).toBe(429);
    expect(ts.audit.tail(50).some((r) => r.action === "/oauth/authorize" && r.outcome === "denied")).toBe(true);
  });

  it("burns the pairing code after use and caps scopes at what the operator granted", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const { code } = pairing.create(["tasks"]);
    const wide = await authorize(clientId, challenge, code, { scope: "tasks admin" });
    expect(wide.status).toBe(302);
    const authCode = new URL(wide.headers.get("location") ?? "").searchParams.get("code") ?? "";
    expect(((await (await exchange(clientId, authCode, verifier)).json()) as { scope: string }).scope).toBe("tasks");
    expect((await authorize(clientId, challenge, code)).status).toBe(403);
  });

  it("grants only the scopes the pairing code carries", async () => {
    const { clientId, verifier, code } = await obtainCode(["tasks", "vault:read"]);
    const res = (await (await exchange(clientId, code, verifier)).json()) as { scope: string };
    expect(res.scope).toBe("tasks vault:read");
  });
});
