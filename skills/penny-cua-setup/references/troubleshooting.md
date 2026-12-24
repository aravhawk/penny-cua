# penny-cua doctor checks

`penny-cua doctor` prints ✔, !, ✘ or i per check, with a `fix:` line for problems. It exits 1 when any check fails. `--json` gives `[{id, title, status, detail, fix?}]` with `status` one of `pass`, `warn`, `fail` or `info`. `--probe` also starts the agent.

| id | Problem | Fix |
| --- | --- | --- |
| `node` | Node older than 26 | Install Node 26 or later. |
| `os` | Windows | Use WSL2, Linux or macOS. |
| `memory` | Under 4 GB RAM | Keep `limits.maxConcurrent` at 1, and enable zram on a Pi. |
| `agent-browser` | Not found | `npm i -g agent-browser`, or reinstall penny-cua. |
| `chrome` | Chromium/Chrome not found | `sudo apt install chromium` (arm64 Linux), install Chrome, or set `browser.executablePath`. |
| `agent-desktop` | Optional. Warns when AT-SPI is unreachable or on Wayland | Run inside the graphical session. On Wayland only accessibility actions work. Browser tasks are unaffected. |
| `perms` | State directory readable by others | `chmod 700 ~/.penny-cua` |
| `config` | Invalid key, ignored | `penny-cua setup` repairs it, or edit the file. |
| `vault` | Not initialized (info) | `penny-cua vault init` |
| `agent` | Agent command not on PATH | Install it (`npm i -g command-code && cmd login`), or change `defaultAgent` or `agents.<name>.command`. |
| `agent-probe` | No ACP handshake (with `--probe`) | Run the agent command by hand to see its output. |
| `agent-auth` | Agent not logged in (with `--probe`) | Log in to the agent (Command Code: `cmd login`). |
| `tokens` | `server.publicUrl` set but no tokens | `penny-cua token create <client-name>` |
| `bind` | Listening on a non-loopback address | Bind to 127.0.0.1 and use a Cloudflare Tunnel. |
| `proxy` | `server.trustProxy` is false behind a tunnel | Remove it (`auto` is the default) or set it to true. |
| `service` | Installed but not running, or its HTTP server failed | `penny-cua service logs`, fix the cause, then `penny-cua service restart`. |
| `linger` | Service stops at logout and does not start at boot | `sudo loginctl enable-linger $USER` |
| `port` | `server.port` in use or failed to bind | `penny-cua setup --port <n>` or set `server.port`, then `penny-cua service restart`. |
| `vault-service` | The service cannot open the vault (passphrase with no `service.env`, or a keychain the service cannot reach) | Re-run `penny-cua setup`, put `PENNY_CUA_VAULT_PASSPHRASE` in `~/.penny-cua/service.env` (mode 600), or `penny-cua vault passwd --method keyfile`. Then `penny-cua service restart`. |
| `payments` | link-cli missing, or Link not signed in | `penny-cua payments setup` |
| `payments-country` | Link account outside the US or Canada | Link agent payments are unavailable for that account. |
| `update-pnpm` | From-source install without pnpm | [Install pnpm](https://pnpm.io/installation) |
| `update-pending` | A new version keeps failing to start | `penny-cua update --rollback` |

These checks are informational: `platform`, `home`, `model`, `vision`, `escalation`, `server`, `cloudflared`, `notifiers`, `captcha`, `email` and `updates`.

## Other problems

- **A task ends `budget_exceeded` immediately.** `limits.dailyBudgetUsd` is used up for the rolling 24 hours. Raise it or wait.
- **"budget caps cannot be enforced" in the logs.** The agent reports no usage, so the dollar caps cannot apply. Rely on `maxSteps` and `timeoutSec`.
- **Tasks are slow to start.** Only `limits.maxConcurrent` tasks run at once (default 1). Others queue, up to `limits.maxQueued` (50).
- **`run --off-peak` does nothing.** Deferral needs `schedule.offPeak.mode` set to `defer`. `penny-cua offpeak` shows the current window.
- **The browser window never shows.** That is expected with no live desktop session, and under the service, which runs `--headless`. Use `penny-cua service install --headed` or `penny-cua run --headed`.
- **A second `penny-cua serve` refuses to start.** The service already owns the state directory. Use it over HTTP, or stop it first.
