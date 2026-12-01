# Remote access, clients and tokens

## Contents

- Client configs
- Tokens
- Cloudflare Tunnel
- OAuth pairing (Claude connectors)
- Webhooks and notifications

## Client configs

Replace `https://penny.example.com` with `server.publicUrl`, or use `http://127.0.0.1:8788` locally (or whatever port you set in `server.port`).

**Claude Code**

```bash
claude mcp add --transport http penny-cua https://penny.example.com/mcp --header "Authorization: Bearer pcua_..."
```

**Cursor** (`~/.cursor/mcp.json`) and other clients with remote HTTP support, such as Codex, OpenCode or Hark. Put the same URL and header wherever the host's MCP settings take them:

```json
{ "mcpServers": { "penny-cua": { "url": "https://penny.example.com/mcp", "headers": { "Authorization": "Bearer pcua_..." } } } }
```

**stdio-only clients**, bridged with `mcp-remote`:

```json
{ "mcpServers": { "penny-cua": { "command": "npx", "args": ["-y", "mcp-remote", "https://penny.example.com/mcp", "--header", "Authorization:${PENNY_AUTH}"], "env": { "PENNY_AUTH": "Bearer pcua_..." } } } }
```

**Local launch** (the client starts penny-cua itself: full trust, no token):

```json
{ "mcpServers": { "penny-cua": { "command": "npx", "args": ["-y", "penny-cua", "serve", "--stdio"] } } }
```

Only one process runs tasks from a state directory. When the background service is running, use HTTP rather than a second stdio server.

**Check it with curl**

```bash
curl -sS http://127.0.0.1:8788/healthz                 # {"status":"ok"}, no auth
curl -sS http://127.0.0.1:8788/mcp -H "Authorization: Bearer pcua_..." \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The server is stateless Streamable HTTP: one JSON-RPC message per `POST /mcp`, with no sessions or SSE. `GET /mcp` returns 405. Long-polls (`wait`, `wait_task`) are capped at 90 s, which stays under Cloudflare's roughly 100 s proxy timeout.

## Tokens

```bash
penny-cua token create hark --scopes tasks --ttl-days 90 --out ~/penny-hark.txt   # 0 days = never expires; default server.tokenTtlDays (90)
penny-cua token list                    # id, name, scopes, status, expiry, last use; never secrets
penny-cua token rotate hark --grace-sec 3600
penny-cua token revoke hark             # by id or by name (all active tokens with that name)
penny-cua token audit --tail 50
```

- Tokens look like `pcua_...`. Only a hash is stored, in `~/.penny-cua/auth/tokens.json`, and the running daemon picks up changes without a restart.
- Create one token per client. Without `admin`, a client sees only tasks started under its own token name.

| Scope | Allows |
| --- | --- |
| `tasks` | All task tools |
| `vault:read` | `vault_list`, `vault_show` (previews only) |
| `vault:write` | `vault_add`, `vault_update`, `vault_remove` |
| `admin` | Everything, including other clients' tasks |

## Cloudflare Tunnel

Keep `server.host` on `127.0.0.1`. penny-cua authenticates every request itself.

```bash
cloudflared tunnel create penny-cua
cloudflared tunnel route dns penny-cua penny.example.com
cloudflared tunnel run penny-cua        # or install it as a service
```

Point the tunnel's ingress at `http://127.0.0.1:<server.port>`:

```yaml
# ~/.cloudflared/config.yml
tunnel: <id>
ingress:
  - hostname: penny.example.com
    service: http://127.0.0.1:8788
  - service: http_status:404
```

- Set `"server": {"publicUrl": "https://penny.example.com"}`, which adds the hostname to the Host and Origin allowlist. Then run `penny-cua service restart`.
- Leave `server.trustProxy` at `auto` so rate limits and lockout see real client IPs from a local `cloudflared`.
- `penny-cua doctor` fails the `tokens` check when `publicUrl` is set but no token exists.

## OAuth pairing (Claude connectors)

UI connectors use OAuth instead of static headers.

1. Set `"server": {"oauth": {"enabled": true}, "publicUrl": "https://penny.example.com"}` and restart the service.
2. Add the connector with the URL `https://penny.example.com/mcp`.
3. On the host, run `penny-cua token pair --scopes tasks` and have the user type the 8-character code into the page the browser opens. The code is single-use and expires after `server.oauth.pairingCodeTtlSec` (300 s).

Paired clients show up in `token list` as `oauth:<client name>`, and `token revoke` removes them.

## Webhooks and notifications

- `callbacks.url` and `callbacks.secret` set a default signed webhook for every task. `callbackUrl` on `start_task` sets one per task.
- `notifiers.telegram` (two-way, limited to `allowedUserIds`) and `notifiers.discord` deliver questions and results to the user's phone, so questions get answered even when the calling agent is not watching.

```json
{ "notifiers": { "telegram": { "botToken": { "env": "PENNY_TELEGRAM_TOKEN" }, "chatId": "123456789", "allowedUserIds": ["123456789"] } } }
```
