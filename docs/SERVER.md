# MCP server and HTTP auth

penny-cua exposes its engine to calling agents over the Model Context Protocol, either on stdio (a local parent process) or on HTTP at `/mcp` (remote agents, tunnels).

## How the HTTP server works

* **Stateless Streamable HTTP.** Every `POST /mcp` carries one JSON-RPC message, gets a JSON response, and is handled by a fresh MCP server bound to the authenticated token. There are no sessions, no SSE streams and no websockets, so Cloudflare Tunnel, load balancers and restarts need no sticky routing. `GET`/`DELETE` on `/mcp` return 405.
* **Long-polling is bounded.** `start_task(wait=…)` and `wait_task` block at most 90 s (less when `server.requestTimeoutMs` is lower), which stays under Cloudflare's ~100 s proxy timeout. A wait that times out returns the current task state, not an error.
* Other routes: `GET /healthz` (no auth, returns `{"status":"ok"}`), and when `server.oauth.enabled` the OAuth endpoints below.

Configuration lives under `server` in `config.json`: `host`, `port`, `publicUrl`, `trustProxy`, `allowedHosts`, `maxBodyBytes`, `requestTimeoutMs`, `rateLimit`, `lockout`, `tokenTtlDays`, `oauth`.

## Tokens

```bash
penny-cua token create hark --scopes tasks --ttl-days 90   # printed once, with ready-to-paste client config
penny-cua token list                                       # id, name, scopes, status, expiry, last used (never secrets)
penny-cua token rotate hark --grace-sec 3600               # new token; old one works for one more hour
penny-cua token revoke hark                                # by id or name
penny-cua token audit --tail 50
```

Tokens look like `pcua_<43 base64url chars>` (256 random bits). Only a SHA-256 hash and the 13-character public id (the token's own prefix, shown by `token list`) are stored, in `auth/tokens.json` (mode 0600). The running daemon re-reads the file when the CLI changes it, so create/revoke/rotate take effect immediately without a restart.

| Scope | Allows |
| --- | --- |
| `tasks` | start/get/wait/cancel/list tasks, send messages, answer questions, artifacts |
| `vault:read` | `vault_list`, `vault_show` (previews only: ids, labels, field names, masked hints, never values) |
| `vault:write` | `vault_add`, `vault_update`, `vault_remove` (values passed in `fields` travel through the calling agent; prefer `generate` or `penny-cua vault add` on the host). See [VAULT.md](VAULT.md#managing-the-vault-over-mcp) |
| `admin` | everything, and visibility of other clients' tasks |

Tools a token cannot use are not listed at all. Without `admin`, a client only sees tasks started by a token with the same name (others look like "not found").

Guidance: one token per client, shortest TTL you can live with, `rotate` instead of editing configs under pressure, and treat the token like a password (it is shown once; if a log or chat captured it, revoke it). The audit log (`auth/audit.log`, JSONL, size-rotated) records client, IP, tool, task id, outcome and request id. Prompts appear only as a short hash and length; tokens, answers and vault values are never written.

## Client configuration

Replace `https://penny.example.com` with your `server.publicUrl` (or `http://127.0.0.1:8788` locally).

**Claude Code**

```bash
claude mcp add --transport http penny-cua https://penny.example.com/mcp --header "Authorization: Bearer pcua_..."
```

**Cursor** (`~/.cursor/mcp.json`) and other clients with remote HTTP support

```json
{ "mcpServers": { "penny-cua": { "url": "https://penny.example.com/mcp", "headers": { "Authorization": "Bearer pcua_..." } } } }
```

**Claude Desktop / Claude custom connectors.** Connectors added in the UI authenticate with OAuth, not static headers: enable `server.oauth.enabled` and set `server.publicUrl`, add the connector with URL `https://penny.example.com/mcp`, then run `penny-cua token pair` on the host and type the printed code into the page the browser opens. Clients that only read a local config file (stdio) can bridge a static token with `mcp-remote`:

```json
{ "mcpServers": { "penny-cua": { "command": "npx", "args": ["-y", "mcp-remote", "https://penny.example.com/mcp", "--header", "Authorization:${PENNY_AUTH}"], "env": { "PENNY_AUTH": "Bearer pcua_..." } } } }
```

**curl**

```bash
curl -sS https://penny.example.com/mcp -H "Authorization: Bearer pcua_..." \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

**stdio** (a local parent process launches penny-cua; full trust, no token): `{ "command": "npx", "args": ["-y", "penny-cua", "serve", "--stdio"] }`.

## OAuth 2.1 with pairing code (optional)

Enable with `"server": { "oauth": { "enabled": true }, "publicUrl": "https://…" }`. Supported: authorization code + PKCE (S256 only), public clients, dynamic client registration (RFC 7591), protected-resource and authorization-server metadata (RFC 9728 / 8414) at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, refresh-token rotation.

The authorize page asks for a **pairing code**: `penny-cua token pair [--scopes tasks,vault:read] [--ttl-sec 300]` writes a hashed, single-use code to `auth/pairing.json` (no network control endpoint is involved). The code is 8 characters, expires after `oauth.pairingCodeTtlSec`, is burned after 5 wrong guesses, and wrong guesses also count toward the per-IP lockout. The paired client gets exactly the scopes chosen at pairing time. Issued access tokens (1 h) and refresh tokens (30 days) are normal entries in the token store: `token list` shows them as `oauth:<client name>`, and `token revoke` kills them.

## Cloudflare Tunnel

```yaml
# ~/.cloudflared/config.yml
tunnel: <id>
ingress:
  - hostname: penny.example.com
    service: http://127.0.0.1:8788
  - service: http_status:404
```

```json
{ "server": { "host": "127.0.0.1", "publicUrl": "https://penny.example.com" } }
```

* Keep `host` on loopback; only `cloudflared` should reach the port.
* `publicUrl` adds the tunnel hostname to the Host/Origin allowlist. Add other names to `allowedHosts` (entries without a port match any port).
* Rate limiting and lockout use `CF-Connecting-IP` (else the rightmost `X-Forwarded-For` entry) when the request comes from this machine, which is what a local `cloudflared` does (`trustProxy: "auto"`, the default). Without that every tunnelled client would share 127.0.0.1, and five bad tokens from anyone would lock everyone out. Set `trustProxy: true` only for a proxy on another host that is the sole way in, since any peer can then claim an address.
* Cloudflare Access in front of the hostname is a good second layer, but service-token headers must still pass through for non-browser MCP clients.

## Hardening summary

Body cap (`maxBodyBytes`, 413), per-request timeout (504), 2 KB URL and 16 KB header limits, `application/json` required, Host and Origin allowlist (DNS rebinding), no stack traces in responses (errors carry a request id that matches the server log), security headers, constant-time token comparison, per-IP and per-token sliding-window rate limits (429 + `Retry-After`), failed-auth lockout per IP and per token prefix, graceful shutdown that lets in-flight requests finish for up to 10 s. Browser-based MCP clients on other origins are rejected unless their origin is in `allowedHosts`.

A lockout on a token prefix also blocks the real token for `lockout.lockSec`: that is deliberate (someone is guessing it), and the prefix is not secret to the owner but is unlikely to be known to an attacker.

## Tools

`start_task`, `get_task`, `wait_task`, `send_message`, `cancel_task`, `list_tasks`, `get_artifacts`, `answer_question`, plus `vault_list`, `vault_show`, `vault_add`, `vault_update` and `vault_remove` by scope (13 tools for an `admin` token; details in [VAULT.md](VAULT.md#managing-the-vault-over-mcp)). A task that needs a human decision returns `status: "waiting_input"` with a `needs_answer` object first in the response (`question_id`, `kind`, `prompt`, `expires_at` and optional `options`, `payment` or `screenshot_artifact_id`). Relay the prompt and call `answer_question` with `task_id` from `id`, `question_id` from `needs_answer.question_id` and the answer as `value`. Resources: `penny://tasks/{id}` and `penny://tasks/{id}/artifacts/{artifactId}`.
