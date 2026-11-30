# Configuration

Config is JSON with `//` line comments allowed, read from `$PENNY_CUA_HOME/config.json` (default `~/.penny-cua/config.json`). Override the file with `--config` or `PENNY_CUA_CONFIG` and the directory with `--home` or `PENNY_CUA_HOME`. Every key is optional. `penny-cua init` writes a starter file; [examples/](../examples) has more.

A bad value stops every command except `setup`, `doctor` and `init`, which still run: `doctor` lists each bad key, and `setup` shows it, asks for a replacement (blank removes the key so the default applies), checks the answer, and only then writes it, keeping the original as `config.json.bak`. A file named with `--config` or `PENNY_CUA_CONFIG` must exist, and `PENNY_CUA_HEADLESS` must be `1`, `true`, `0`, `false` or `auto`; neither is silently ignored.

Values that hold credentials accept a literal, `{"env": "NAME"}`, or `{"vault": "<secret id>", "field": "key"}`.

| Key | Default | Meaning |
| --- | --- | --- |
| `defaultAgent` | `command-code` | Agent used when a task names none. See [AGENTS.md](AGENTS.md). |
| `agents.<name>` | | Merged over the preset: `command`, `args`, `env`, `model`, `modelSelect`, `authMethod`, `pricing`, `supportsLoadSession`, `permissions`, `provider`. |
| `limits.maxConcurrent` | 1 | Tasks running at once. One Chromium plus an agent is about what a Pi 5 handles. |
| `limits.maxQueued` | 50 | Queue length before `start_task` is refused. |
| `limits.maxSteps` | 80 | Tool calls per task. |
| `limits.timeoutSec` | 1200 | Wall clock per task, not counting time spent waiting for a human. |
| `limits.questionTimeoutSec` | 1800 | How long a question waits for an answer. |
| `limits.budgetUsd` | none | Per-task spend cap. |
| `limits.dailyBudgetUsd` | none | Rolling 24-hour spend cap across tasks. |
| `browser.headless` | `auto` | `auto` opens a window only when this user has a live Wayland or X11 session (macOS: a GUI login) and otherwise runs headless. `true` always runs headless. `false` asks for a window and still falls back to headless when none exists. The mode picked is logged on every task. `--headless`, `--headed` and `PENNY_CUA_HEADLESS=1\|0\|auto` override it. |
| `browser.tools` | `lean` | `lean` offers the 17 browser tools tasks use; `full` offers agent-browser's whole core set at about seven times the token cost. |
| `browser.maxOutputChars` | 12000 | Longest text a browser tool returns to the agent (0 = no cap). |
| `browser.executablePath` | auto | Chromium or Chrome binary. Found on `PATH` otherwise. |
| `browser.stealth` | true | No automation flag, a normal desktop user agent. |
| `browser.humanize` | true | Clicks use a human-like pointer path. |
| `browser.userAgent`, `viewport`, `locale`, `args`, `proxy`, `display` | | Launch details. |
| `desktop.enabled` | `auto` | Offer agent-desktop when installed and the platform supports it. |
| `server.host`, `port` | `127.0.0.1`, 8787 | Bind address. Keep loopback and use a tunnel for remote access. |
| `server.publicUrl` | | External address, `pc.example.com` or `https://pc.example.com`. A bare hostname becomes `https://`, paths are dropped, and plain `http://` is only accepted for localhost. Used in OAuth metadata and the Host allow-list. |
| `server.trustProxy` | false | Take the client IP from `CF-Connecting-IP` / `X-Forwarded-For`. |
| `server.allowedHosts` | | Extra Host/Origin values accepted. |
| `server.rateLimit`, `lockout`, `maxBodyBytes`, `requestTimeoutMs` | 120 req/min, 5 failures/5 min locks for 15 min, 1 MiB, 120 s | See [SERVER.md](SERVER.md). |
| `server.tokenTtlDays` | 90 | Default token lifetime (0 = never expires). |
| `server.oauth.enabled` | false | OAuth 2.1 with pairing codes. |
| `notifiers.telegram`, `notifiers.discord` | | Where questions and results are sent. See [DEPLOYMENT.md](DEPLOYMENT.md). |
| `captcha.providers` | [] | `capsolver`, `2captcha`, `anticaptcha` or `custom`, each with an `apiKey`. |
| `captcha.builtinAttempts` | 2 | Tries by the agent itself before escalating. |
| `captcha.hitlFallback` | true | Ask a human when everything else failed. |
| `captcha.maxSpendUsd` | none | Solver spend cap per task. |
| `email.imap`, `email.gmail` | | Mailbox used to read verification codes and links. |
| `schedule.offPeak` | `hint` | See [AGENTS.md](AGENTS.md#off-peak-scheduling). |
| `schedule.cron` | [] | Recurring tasks: `{name, cron, timezone, task: {prompt, ...}, enabled}`. Run while `serve` runs. |
| `callbacks.url`, `secret` | | Default webhook for tasks without `callbackUrl`; `secret` signs the body. |
| `callbacks.allowedHosts` | [] | Webhook hosts allowed even if they resolve to private addresses. |
| `autoUpdate` | true | The daemon updates itself between tasks. See [UPDATES.md](UPDATES.md). |
| `update.channel`, `pin`, `intervalHours`, `verify` | `stable`, none, 24, `auto` | Which releases to follow, a version or ref to stay on, how often to check, and whether an unverifiable release is refused (`require`) or only a failing one (`auto`). |
| `logLevel` | `info` | `debug`, `info`, `warn`, `error`; logs go to stderr. |

## Environment

| Variable | Purpose |
| --- | --- |
| `PENNY_CUA_HOME`, `PENNY_CUA_CONFIG` | State directory and config file. |
| `PENNY_CUA_HEADLESS` | `1`, `0` or `auto`: the same as `browser.headless`. |
| `PENNY_CUA_VAULT_PASSPHRASE`, `PENNY_CUA_VAULT_PASSPHRASE_FILE` | Unlock a passphrase-protected vault without a prompt (headless servers). |
