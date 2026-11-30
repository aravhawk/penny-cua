# Changelog

## Unreleased

- Fix: a bad value in `config.json` (for example `server.publicUrl` typed without `https://`) stopped every command, including `setup`, the one that could fix it. `server.publicUrl` now accepts a bare hostname; `setup`, `doctor` and `init` load a broken config leniently, name each bad key, and `setup` offers to correct it in place (validated before it writes, original kept as `.bak`).
- Setup prompts re-ask instead of guessing: a mistyped agent no longer falls back to the default, y/n answers must be y or n, and the client name is checked. `--agent` is validated before anything is written.
- A `--config` file that does not exist, and an invalid `PENNY_CUA_HEADLESS`, are now errors instead of being silently ignored.

## 0.1.0 (unreleased)

First release: ACP client and task engine, MCP server with token auth, encrypted vault and identity tools, Chromium through agent-browser, optional agent-desktop, CLI, background service, self-update, setup wizard, Cloudflare Tunnel example.
