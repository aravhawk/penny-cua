# penny-cua

Hand browser and desktop tasks from an expensive agent to a cheap one that does them on a real computer.

[![CI](https://github.com/aravhawk/penny-cua/actions/workflows/ci.yml/badge.svg)](https://github.com/aravhawk/penny-cua/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/penny-cua)](https://www.npmjs.com/package/penny-cua)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Frontier agents are poor value for clicking through forty web pages. penny-cua is the handoff target: an
[Agent Client Protocol](https://agentclientprotocol.com) client that runs any ACP agent (Command Code with DeepSeek by default) against a real
Chromium through [agent-browser](https://github.com/vercel-labs/agent-browser), and optionally the desktop through
[agent-desktop](https://github.com/vercel-labs/agent-desktop). The caller gets structured JSON, artifacts and usage with a cost source. It runs on a Raspberry Pi 5.

## Why

* **Cheap.** The agent reads accessibility snapshots (`@e12 [button] "Checkout"`); a small annotated screenshot comes only when a page needs one, and penny-cua limits steps and time. Dollar caps require metered usage.
* **Secrets stay out of the model.** The agent asks for `fill_secret(secret_id, field)`; the daemon decrypts the vault entry and types it. Values are scrubbed from everything the agent can read, including what a page echoes back.
* **It asks instead of getting stuck.** An SMS code, a "tap Yes on your phone" prompt, a captcha it can't solve or a purchase pauses the task with a typed question for you or the calling agent, then resumes where it stopped.

## Quickstart

Needs Node 26+, Chromium or Chrome, and an ACP agent. This uses [Command Code](https://commandcode.ai). Install it from [npm](https://www.npmjs.com/package/penny-cua), or from source with [pnpm](https://pnpm.io/installation).

```bash
npm i -g penny-cua
# or from source:
# git clone https://github.com/aravhawk/penny-cua && cd penny-cua
# pnpm install --frozen-lockfile && pnpm build && pnpm add -g .
npm i -g command-code && cmd login
penny-cua setup                # checks the machine, the agent login, creates a vault, offers Stripe Link payments, picks a free port, installs the service
penny-cua run "Open news.ycombinator.com and return the top 3 titles as JSON"
```

* **Raspberry Pi OS (arm64):** `sudo apt install chromium` first. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
* **Linux x64:** install `chromium` or Google Chrome. **macOS:** Chrome is picked up from `/Applications`.
* **Display:** you never configure one. A window opens only if you have a live desktop session, otherwise the browser runs headless. Force either with `--headless` or `--headed`.

## Agent setup prompt

Paste this into Claude Code, Codex or Grok Bot to set penny-cua up from source:

```text
Set up penny-cua from source on this machine (Linux or macOS; on Windows use WSL2).

1. Check that `node --version` is 26 or later and pnpm is installed.
2. git clone https://github.com/aravhawk/penny-cua.git && cd penny-cua
3. pnpm install --frozen-lockfile && pnpm check
4. pnpm add -g .
   Keep the clone: the global penny-cua command points into it. If pnpm has no
   global bin directory, run `pnpm setup` and open a new shell.
5. Make sure Chromium or Google Chrome is installed. Run `npm i -g command-code`,
   then ask me to run `cmd login` myself.
6. No environment variables are required. Set these only if I ask:
   PENNY_CUA_HOME (state directory), PENNY_CUA_CONFIG (config file),
   PENNY_CUA_HEADLESS (1, 0 or auto), PENNY_CUA_VAULT_PASSPHRASE or
   PENNY_CUA_VAULT_PASSPHRASE_FILE (unlocks a passphrase vault).
   Never ask me to paste a secret into chat.
7. Verify: `penny-cua --version`, then `penny-cua doctor --probe`. Fix what it reports.
8. Run: penny-cua run "Open example.com and return the page heading as JSON"
   and show me the result.

`penny-cua setup` is an interactive wizard (vault, payments, background service).
Leave it for me to run.
```

## Run it in the background

```bash
penny-cua service install      # systemd user unit (Linux) or launchd agent (macOS): headless, starts at boot, restarts on failure
penny-cua service status       # also: logs -f, restart, uninstall
```

Running tasks are saved on shutdown and resume after a restart. The service updates itself between tasks: stable releases only, verified before they are installed, rolled back if the new version does not start (`autoUpdate: false` turns it off; details in [docs/UPDATES.md](docs/UPDATES.md)).

## Use it from another agent

```bash
penny-cua serve                                  # MCP over Streamable HTTP on 127.0.0.1:8788/mcp
penny-cua token create my-agent --scopes tasks   # printed once, stored hashed
```

Or let the host launch it: `{"command": "npx", "args": ["-y", "penny-cua", "serve", "--stdio"]}`. The tools are `start_task`, `get_task`, `wait_task`,
`send_message`, `cancel_task`, `list_tasks`, `get_artifacts` and `answer_question`, plus `vault_list`, `vault_show`, `vault_add`, `vault_update`
and `vault_remove` for tokens with the `vault:read`/`vault:write` scopes. A paused MCP task includes these fields.

```json
{
  "needs_answer": { "question_id": "q1", "kind": "code", "prompt": "Enter the SMS code", "expires_at": "2030-01-01T00:00:00.000Z" },
  "id": "task_example",
  "status": "waiting_input"
}
```

Ask the user for the code, then call `answer_question` with `task_id` from `id`, `question_id` from `needs_answer.question_id` and the code as `value`. Resume `wait_task` on the same task. Client configs for Claude, Cursor and others are in [docs/SERVER.md](docs/SERVER.md);
the delegation loop and webhooks are in [docs/HANDOFF.md](docs/HANDOFF.md).

## Agent skills

Teach your coding agent (Claude Code, Cursor, Codex, OpenCode, Hark and others) to use penny-cua with [Agent Skills](https://skills.sh):

```bash
npx skills add aravhawk/penny-cua
```

* `penny-cua`: hand off browser and desktop tasks. It covers writing the prompt with success criteria and `outputSchema`, `startUrl`, `allowedDomains` and `budgetUsd`, referring to vault logins by label, the start, wait and answer loop, Link payment approvals, results, failures and when not to delegate.
* `penny-cua-setup`: install, the setup wizard, the port, unlocking the vault for the service, Link payments, tokens and client configs, Cloudflare Tunnel and doctor-driven troubleshooting.

The skills live in [skills/](skills). `tests/skills/skills.test.ts` checks that every tool, command, flag and config key they name exists.

## Logins and 2FA

```bash
penny-cua vault init
penny-cua vault add login --label GitHub --site github.com    # hidden prompts; nothing goes through argv
```

A calling agent with the `vault:write` scope can also add, update and remove entries over MCP, with server-generated passwords that never pass through it
([docs/VAULT.md](docs/VAULT.md#managing-the-vault-over-mcp)). Saved logins sign in automatically, TOTP codes come from the vault, email codes and links are read over IMAP or Gmail,
and new accounts get a generated password saved before it is used. Details and the captcha ladder are in [docs/IDENTITY.md](docs/IDENTITY.md).

## Payments

penny-cua never stores a card number. Checkouts are paid with one-time virtual cards from [Link](https://link.com) by Stripe, through Stripe's open-source [`@stripe/link-cli`](https://github.com/stripe/link-cli) (MIT, installed from npm, not bundled). This project is not affiliated with or endorsed by Stripe.

```bash
penny-cua payments setup     # installs link-cli if needed, signs in with payment access only, shows a URL and a phrase to confirm
penny-cua payments status    # signed in? spend limits left?
penny-cua payments logout
```

`penny-cua setup` asks whether to do this now or later; later is fine. When the agent reaches a checkout it calls `request_payment` with the amount, currency, merchant and cart items. penny-cua then creates the Link request itself, asks you in the Link app (the question also goes to the calling agent, Telegram and Discord with the approval link) and waits for Link to report it approved. A chat reply cannot approve a payment, only cancel it. After approval penny-cua fetches the one-time card into a private file, re-checks that the page total is within 0.5% of what you approved, types the card into that merchant's page only, and deletes the file. The agent and the model never see the number. Clicking the final buy button needs a separate permission in the same approval.

Link's limits apply: US and Canadian accounts, $500 per payment and $500 a day, one-time cards. `payments.test` makes Link issue test cards that charge nothing. Cards saved by an older version are refused; `penny-cua vault remove-cards` deletes them. Details: [docs/IDENTITY.md](docs/IDENTITY.md#payments).

## Configuration

Everything is optional. A typical `~/.penny-cua/config.json`:

```json
{
  "defaultAgent": "command-code",
  "limits": { "maxSteps": 60, "timeoutSec": 900, "budgetUsd": 0.25, "dailyBudgetUsd": 2 },
  "browser": { "headless": "auto" },
  "server": { "publicUrl": "penny.example.com" },
  "notifiers": { "telegram": { "botToken": { "env": "PENNY_TELEGRAM_TOKEN" }, "chatId": "123456789" } }
}
```

Another agent is a `command` away (`fx`, `opencode`, `codex` and `claude-code` have presets; `fx` runs DeepSeek V4.1 Flash on Vercel Token Pass). Every option is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md); agents, cost
caps and off-peak scheduling are in [docs/AGENTS.md](docs/AGENTS.md).

## Cost

Read MCP `usage.cost_usd` together with `usage.cost_source`. The agent can report a cost (`agent`), or penny-cua can estimate it from token pricing (`estimated`). With `unknown`, a zero means the cost is unavailable. Dollar caps cannot be enforced without a cost signal.

`penny-cua offpeak` shows the configured pricing windows. If your provider offers lower rates at those times, `run --off-peak` can defer a task to the next window.

## Running it

The service, display handling, a Cloudflare Tunnel config and Telegram/Discord notifications are covered in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). The design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md);
what is and is not protected is in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).

## Status

Tested: the engine against a scripted mock ACP agent and real Chromium, the vault, redaction, the server and its auth, the CLI, and the Command Code ACP handshake.
Not yet exercised against the real thing: a logged-in agent running a full task, OS keychains, the captcha solver APIs, Telegram and Discord, `opencode acp`, and a Pi with Wayland.
Screenshots can't be redacted. You are responsible for following the terms of the sites you automate.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
