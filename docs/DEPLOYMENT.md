# Deployment

## Raspberry Pi 5 (Raspberry Pi OS, labwc/Wayland)

```bash
sudo apt install -y chromium
git clone https://github.com/aravhawk/penny-cua && cd penny-cua
npm install && npm run build && npm link
npm i -g command-code && cmd login
penny-cua init && penny-cua doctor --probe
```

Run penny-cua inside the desktop session (Pi Connect screen sharing, VNC, or the local display) and Chromium opens headed, so you can watch. Google ships no arm64 Linux Chrome; the distro `chromium` works. For a headless Pi add `--headless` or `browser.headless`.

Desktop automation on Wayland: agent-desktop reads the AT-SPI accessibility tree, so it can click and type into named controls. Wayland blocks synthetic pointer and keyboard input from ordinary clients, so coordinate clicks and raw key presses are unavailable; `doctor` reports this and the agent is told. Use the browser for web content.

## systemd

For a desktop host, install the user unit so the daemon shares your graphical session:

```bash
mkdir -p ~/.config/systemd/user && cp deploy/systemd/penny-cua.service ~/.config/systemd/user/
# edit ExecStart to the absolute path from: command -v penny-cua
systemctl --user daemon-reload && systemctl --user enable --now penny-cua
loginctl enable-linger "$USER"
journalctl --user -u penny-cua -f
```

If the service starts before the compositor, import the session variables: `systemctl --user import-environment WAYLAND_DISPLAY DISPLAY XDG_RUNTIME_DIR`. Put `PENNY_CUA_VAULT_PASSPHRASE` (mode 600) in `~/.penny-cua/service.env` if the vault uses a passphrase.

For a server without a desktop use `deploy/systemd/penny-cua-headless.service`, which runs as a dedicated user with browser tasks headless.

## Public access with Cloudflare Tunnel

Keep `server.host` on 127.0.0.1 and publish it through a tunnel; penny-cua authenticates every request itself, so Cloudflare Access is optional.

```bash
cloudflared tunnel create penny-cua
cloudflared tunnel route dns penny-cua penny.example.com
cloudflared tunnel --config deploy/cloudflared/config.yml run penny-cua    # or install deploy/cloudflared/cloudflared.service
penny-cua token create my-agent --scopes tasks
```

Set `server.publicUrl`, `server.trustProxy: true` and `server.allowedHosts` (see [SERVER.md](SERVER.md)). A complete Pi config is in [examples/config.pi.json](../examples/config.pi.json).

## Notifications

Questions and results can also go to a chat app so you can answer from your phone.

```json
{ "notifiers": {
    "telegram": { "botToken": { "env": "PENNY_TELEGRAM_TOKEN" }, "chatId": "123456789", "allowedUserIds": ["123456789"] },
    "discord": { "webhookUrl": { "env": "PENNY_DISCORD_WEBHOOK" } } } }
```

Telegram is two-way: reply to the message (or tap a button) and only `allowedUserIds` are heard. Discord posts through the webhook; to answer by replying, also set `botToken` and `channelId`. Both are tested against mocked APIs only.
