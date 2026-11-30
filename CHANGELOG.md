# Changelog

## 0.1.0 (unreleased)

First release: ACP client and task engine, MCP server with token auth, encrypted vault and identity tools, Chromium through agent-browser, optional agent-desktop, CLI, background service, self-update, setup wizard, Cloudflare Tunnel example.

Config handling: URL settings accept a bare host (`cc.example.com` becomes `https://cc.example.com`); `setup` validates every value before writing it, asks again instead of exiting, and repairs invalid keys in an existing config; `setup` and `doctor` still run when the config file is invalid and name the bad keys; config writes are atomic and keep a `.bak` copy.
