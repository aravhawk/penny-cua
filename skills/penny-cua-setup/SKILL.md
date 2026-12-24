---
name: penny-cua-setup
description: Install, configure, connect and repair a penny-cua server, the computer-use delegate behind the start_task MCP tools. Load it when the user wants to install or set up penny-cua, run the setup wizard, connect Claude Code, Cursor, Codex, OpenCode, Hark or another MCP client to it, create or rotate tokens, expose it through a Cloudflare Tunnel, unlock the vault for the background service, set up Stripe Link payments, change the port, or fix errors such as connection refused, 401, "port in use", "Vault is locked", "Payments are not set up", or a failing penny-cua doctor check.
---

# penny-cua setup and operations

penny-cua is a daemon on the user's machine (Linux, macOS or a Raspberry Pi 5; not Windows, use WSL2). It serves MCP on `http://127.0.0.1:8788/mcp` by default, keeps state in `~/.penny-cua` (override with `PENNY_CUA_HOME` or `--home`), and reads `~/.penny-cua/config.json` (override with `PENNY_CUA_CONFIG` or `--config`). To use a running server, load the `penny-cua` skill.

## Ground rules

- Run commands yourself only on the user's own machine and only when they asked. Several steps are interactive and need the person at the terminal: vault passphrases, the Link sign-in phrase, hidden `vault add` prompts, OAuth pairing codes. Hand those to the user and never ask them to paste a secret into chat.
- Tokens are shown once. Prefer `penny-cua token create <name> --out <file>` (mode 600) over printing one into your context. Never echo, log or commit a token.
- Run `penny-cua doctor` before and after any change. It names the problem and the fix.

## Install

```bash
node --version                 # needs 26 or later
npm i -g penny-cua
npm i -g command-code && cmd login     # the default ACP agent (Command Code); cmd login is interactive
penny-cua setup                # interactive wizard, needs a TTY
```

- Chromium or Chrome must be installed. On Raspberry Pi OS or arm64 Linux, run `sudo apt install chromium` (Google ships no arm64 Linux Chrome). On macOS, Chrome in `/Applications` is found automatically. Otherwise set `browser.executablePath`.
- From source: `git clone https://github.com/aravhawk/penny-cua && cd penny-cua && pnpm install --frozen-lockfile && pnpm build && pnpm link --global`.
- Other agents have presets: `fx` (Vercel's fx with DeepSeek V4.1 Flash on Token Pass; log in with `fx login vercel`), `opencode`, `codex` and `claude-code`. Pick one with `penny-cua setup --agent <name>`. `penny-cua agents` lists them.

## The setup wizard

`penny-cua setup` is safe to re-run. First it offers to repair invalid config keys. Then it walks through seven steps:

1. **Environment**: Node, agent-browser and Chromium.
2. **Agent**: picks the agent and starts it to check the login.
3. **Vault**: creates the encrypted vault for logins and TOTP seeds.
4. **Payments**: Stripe Link now or later. Later is fine.
5. **Port**: suggests a free one. `--port <n>` skips the question, and the choice is saved as `server.port`.
6. **Other agents**: optionally creates a `tasks` token and asks for `server.publicUrl`.
7. **Background service**: before installing, asks how the service opens the vault.

Flags:
- `-y, --yes` accepts every default without asking, which is the only mode that works without a TTY. With it the wizard creates a vault, leaves payments for later, creates no token, installs the service, and leaves a passphrase vault locked for the service.
- `-a, --agent <name>` picks the agent.
- `-p, --port <n>` sets the port.

Then check the result:

```bash
penny-cua doctor --probe       # --probe also starts the agent and opens a session
penny-cua run "Open example.com and return the page heading as JSON"
```

## Background service

```bash
penny-cua service install      # systemd user unit (Linux) or launchd agent (macOS), runs serve --headless
penny-cua service status       # exit code 3 when installed but down or its HTTP server failed
penny-cua service logs -f
penny-cua service restart      # after config changes; running tasks resume
penny-cua service uninstall
```

- On Linux it enables lingering so the service starts at boot. If that is refused, run `sudo loginctl enable-linger $USER`.
- `service install --headed` lets tasks use a live desktop session.
- Without a service, run `penny-cua serve` in the foreground (HTTP), or let the MCP client launch `penny-cua serve --stdio`.

## Vault for the service

The service cannot type a passphrase. Pick one of these, then run `penny-cua service restart`:

- Put `PENNY_CUA_VAULT_PASSPHRASE=...` in `~/.penny-cua/service.env` with mode 600. `serve` reads it, and variables already in the environment win. `PENNY_CUA_VAULT_PASSPHRASE_FILE` also works.
- Switch to a key file with `penny-cua vault passwd --method keyfile`. It is weaker: anyone who can read the home directory can open the vault.
- Re-run `penny-cua setup`. Step 7 offers both options.

The user adds secrets on the host with hidden prompts (never argv):

```bash
penny-cua vault init                                   # --method auto|keychain|passphrase|keyfile
penny-cua vault add login --label GitHub --site github.com
penny-cua vault add totp --label "GitHub 2FA"
penny-cua vault list                                   # masked previews only
penny-cua vault status
```

Set `--site` on logins, because a login only fills on that host or its subdomains. Cards are never stored. `penny-cua vault remove-cards` deletes cards saved by older versions.

## Payments (Stripe Link)

```bash
penny-cua payments setup       # installs @stripe/link-cli, signs in with payment access only; the user confirms a phrase in the Link app
penny-cua payments status      # signed in? spend limits left?
penny-cua payments logout
```

- Link supports US and Canadian accounts only, with $500 per payment and $500 a day.
- Set `payments.test: true` to get test cards that charge nothing.
- `payments.approvalTimeoutSec` (30-1800, default 1800) sets how long the user has to approve in the Link app.
- Tasks only offer payments while Link is signed in.

## Connect an MCP client

```bash
penny-cua token create my-agent --scopes tasks --ttl-days 90 --out ~/penny-my-agent.txt
```

- Scopes are `tasks`, `vault:read`, `vault:write` and `admin`, comma-separated. Give clients `tasks` only unless they need more.
- The file holds the token and ready-made client configs.
- Claude Code: `claude mcp add --transport http penny-cua http://127.0.0.1:8788/mcp --header "Authorization: Bearer pcua_..."`.
- Local stdio, which needs no token and has full trust: `{"command": "npx", "args": ["-y", "penny-cua", "serve", "--stdio"]}`.
- Other clients, remote access through a Cloudflare Tunnel, OAuth pairing for Claude connectors, and token rotation: [references/remote-access.md](references/remote-access.md).

## Configuration

Every key is optional. Edit `~/.penny-cua/config.json` (JSON with `//` comments), then run `penny-cua doctor` and `penny-cua service restart`. `penny-cua init` writes a starter file. Common keys:

- `defaultAgent`
- `limits.maxSteps` (80), `limits.timeoutSec` (1200), `limits.budgetUsd`, `limits.dailyBudgetUsd`, `limits.maxConcurrent` (1)
- `browser.headless` (`auto`)
- `server.port` (8788), `server.host` (127.0.0.1), `server.publicUrl`
- `notifiers.telegram`, `notifiers.discord`
- `captcha.providers`, `email.imap`, `email.gmail`
- `schedule.offPeak.mode`, `autoUpdate`

Credential values accept `{"env": "NAME"}` or `{"vault": "<id>", "field": "..."}` instead of literals.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Connection refused on the MCP URL | Run `penny-cua service status`. Not installed: `penny-cua service install`. Down: `penny-cua service logs`, then `penny-cua service restart`. |
| "port ... is already in use" | Run `penny-cua setup --port <free port>`, or set `server.port`, then `penny-cua service restart`. `doctor` names the holder and a free port. Update the client URL afterwards. |
| 401 or "unauthorized" | The token is wrong, expired or revoked. Run `penny-cua token list`, then `token create` or `token rotate`. Repeated failures lock out the IP or token prefix for `server.lockout.lockSec` (900 s). |
| 403 or Host or Origin rejected behind a tunnel | Set `server.publicUrl`, or add the name to `server.allowedHosts`. |
| Tasks warn "Vault is locked", or MCP error `vault_locked` | See "Vault for the service" above. |
| "Payments are not set up" or "Link is not signed in" | `penny-cua payments setup`. |
| Agent not found or not logged in | Install it and log in (Command Code: `npm i -g command-code && cmd login`). Then `penny-cua doctor --probe`. |
| Chromium not found | Install it, or set `browser.executablePath`. |
| Invalid config key | `penny-cua setup` repairs it, or edit the file. Invalid keys are ignored and the default applies. |
| Bad update | `penny-cua update --rollback`. `penny-cua update --check` only reports. |

Every `doctor` check and its fix: [references/troubleshooting.md](references/troubleshooting.md).
