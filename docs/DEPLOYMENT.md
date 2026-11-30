# Deployment

## Raspberry Pi 5 (Raspberry Pi OS, labwc/Wayland)

```bash
sudo apt install -y chromium
npm i -g penny-cua
# or from source (corepack enable provides pnpm):
#   git clone https://github.com/aravhawk/penny-cua && cd penny-cua
#   pnpm install --frozen-lockfile && pnpm build && pnpm link --global
npm i -g command-code && cmd login
penny-cua setup
```

Google ships no arm64 Linux Chrome; the distro `chromium` works. Desktop automation on Wayland: agent-desktop reads the AT-SPI accessibility tree, so it can click and type into named controls. Wayland blocks synthetic pointer and keyboard input from ordinary clients, so coordinate clicks and raw key presses are unavailable; `doctor` reports this and the agent is told. Use the browser for web content.

## Display

penny-cua never needs a display configured. For each task it looks for a live session: first the environment (`WAYLAND_DISPLAY`, `DISPLAY`), then, so an SSH shell or a service still finds the desktop, this user's own Wayland sockets in `/run/user/<uid>` and X11 sockets in `/tmp/.X11-unix`. Only sockets owned by the same user that answer a connection are used. With none, or on a Mac without a GUI login, the task runs headless, and the choice is written to the task log (`browser: headless (no graphical session found for this user)`). `browser.headless`, `--headless`, `--headed` and `PENNY_CUA_HEADLESS` override it; see [CONFIGURATION.md](CONFIGURATION.md).

## Background service

```bash
penny-cua service install      # writes the unit, starts it now and at every boot
penny-cua service status       # running, healthy, starts at boot, keeps running after logout
penny-cua service logs -f      # journalctl --user on Linux, the log file on macOS
penny-cua service restart
penny-cua service uninstall
```

On Linux this is a systemd user unit (`~/.config/systemd/user/penny-cua.service`) with `Restart=on-failure`; `install` (re)starts it so a changed unit or config takes effect, and runs `loginctl enable-linger` so it starts at boot and survives logout, and tells you the `sudo` command if that is refused. On macOS it is a launchd agent (`~/Library/LaunchAgents/ai.penny-cua.plist`) that starts at login, so turn on automatic login for unattended reboots. The unit records the `PATH` it was installed with, because service managers start with one that lacks npm and nvm directories, and runs `serve --headless`; `service install --headed` lets tasks use a desktop session when one exists.

On shutdown (stop, restart, update, reboot) running tasks are saved and the next start resumes them from their saved agent session, up to three times per task. A passphrase-protected vault cannot be unlocked by a service that cannot prompt: put `PENNY_CUA_VAULT_PASSPHRASE=...` in `service.env` in the state directory (`~/.penny-cua/service.env`, mode 600; `serve` reads it on Linux and macOS alike, and variables already set win), or use a key-file vault (`penny-cua vault passwd --method keyfile`).

**Port in use.** The HTTP/MCP server listens on `server.port` (default 8788). If something else holds it (another MCP server on the same machine, say), the service logs the reason and who holds the port, keeps running without its HTTP server so `penny-cua run`, `tasks` and schedules still work, and records the failure: `penny-cua service status` and `penny-cua doctor` report it (`doctor` names the holder and the next free port). `penny-cua setup` checks the port before it installs the service and offers a free one. A foreground `penny-cua serve` exits with the same message instead. Fix it by setting `server.port` and running `penny-cua service restart`.

**Vault.** `penny-cua setup` asks how the service should open a passphrase-protected vault (store the passphrase in `service.env`, or switch to a key file) and a keychain vault the service cannot reach (switch to a key file); `doctor` flags a vault the service cannot open.

Only one process runs tasks from a state directory. While the service runs, `penny-cua run` hands its task to it and follows it; a second `serve` refuses to start instead of taking over the service's tasks.

For a multi-user server, `deploy/systemd/penny-cua-headless.service` is a hardened system unit that runs as a dedicated user.

## Public access with Cloudflare Tunnel

Keep `server.host` on 127.0.0.1 and publish it through a tunnel; penny-cua authenticates every request itself, so Cloudflare Access is optional.

```bash
cloudflared tunnel create penny-cua
cloudflared tunnel route dns penny-cua penny.example.com
cloudflared tunnel --config deploy/cloudflared/config.yml run penny-cua    # or install deploy/cloudflared/cloudflared.service
penny-cua token create my-agent --scopes tasks
```

Point the tunnel at `http://127.0.0.1:<port>`, the port `penny-cua setup` chose (8787 unless it was taken; `penny-cua setup --port <n>` picks one). Set `server.publicUrl` (`penny-cua setup` asks for it when it creates a token); client addresses come from the tunnel's headers automatically (see [SERVER.md](SERVER.md)). A complete Pi config is in [examples/config.pi.json](../examples/config.pi.json).

## Notifications

Questions and results can also go to a chat app so you can answer from your phone.

```json
{ "notifiers": {
    "telegram": { "botToken": { "env": "PENNY_TELEGRAM_TOKEN" }, "chatId": "123456789", "allowedUserIds": ["123456789"] },
    "discord": { "webhookUrl": { "env": "PENNY_DISCORD_WEBHOOK" } } } }
```

Telegram is two-way: reply to the message (or tap a button) and only `allowedUserIds` are heard. Discord posts through the webhook; to answer by replying, also set `botToken` and `channelId`. Both are tested against mocked APIs only.
