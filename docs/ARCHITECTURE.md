# Architecture

penny-cua is a daemon and an [ACP](https://agentclientprotocol.com) client. A calling agent hands it a browser or desktop task; it runs the task with a cheap
ACP agent and returns a structured result.

```text
 calling agent ──MCP (HTTP / stdio)──▶ server/ ──▶ engine/ ◀── CLI · webhooks · cron
                                                      │ one ACP session per task
                                                      ▼
                          ACP agent (cmd acp, opencode acp, gemini --acp, ...)
                                      │  session/new { mcpServers }
              ┌───────────────────────┼─────────────────────────┐
              ▼                       ▼                         ▼
   browser (redacting proxy      desktop                    penny (stdio relay)
   → agent-browser → Chromium)   (agent-desktop)            ask_human, finish_task, vault tools…
              ▲                                                  │ loopback RPC, per-task token
              └──────── BrowserDriver ◀──── daemon: ToolDefinitions (vault, captcha, email, payments)
```

## Modules

| Directory | Responsibility |
| --- | --- |
| `src/engine` | Task lifecycle: queue, caps, usage and cost, ACP client and presets, human-in-the-loop, prompt and skills, artifacts, webhooks, cron, notifiers. See [ENGINE.md](ENGINE.md). |
| `src/server` | MCP server (stdio and Streamable HTTP) and its auth: tokens, rate limit, lockout, audit log, OAuth. See [SERVER.md](SERVER.md). |
| `src/vault`, `src/identity` | Encrypted vault; the tools that use it: fill secrets, TOTP, email codes, captchas, payments. See [VAULT.md](VAULT.md), [IDENTITY.md](IDENTITY.md). |
| `src/browser`, `src/desktop` | Display detection (headed or headless per task), agent-browser launch plan, the redacting MCP proxy with its lean tool set and snapshot compaction, a secret-safe `BrowserDriver`; agent-desktop detection. |
| `src/service`, `src/update` | The systemd and launchd service; self-update for git and npm installs with staging, verification and rollback. See [DEPLOYMENT.md](DEPLOYMENT.md), [UPDATES.md](UPDATES.md). |
| `src/doctor` | The checks behind `penny-cua doctor`. |
| `src/cli`, `src/app.ts` | The commander CLI and `createApp`, the composition root. |
| `src/types.ts`, `src/config`, `src/util` | Contracts shared across modules, the config schema, small helpers. |

Modules talk through the interfaces in `src/types.ts` (`Engine`, `Vault`, `BrowserDriver`, `ToolDefinition`, `Notifier`), not through each other's internals.

## One task

1. `startTask` stores the task and queues it. When a slot is free the runner creates the task directory, mints a per-task RPC token and asks the browser factory for a Chromium session and MCP servers.
2. The runner spawns the ACP agent in the task directory with a minimal environment, opens a session with the browser, desktop and `penny` MCP servers, and sends the prompt (built from `prompts/*.md` plus the task).
3. Agent tool calls reach agent-browser through the redacting proxy and the daemon's tools through the relay. A tool that needs a human pauses the task (`waiting_input`) until an answer arrives or the question times out.
4. The task ends when the agent calls `finish_task`, or when a cap (steps, time, budget) stops it. The runner writes `summary.json`, closes the browser and fires the webhook.

## State

Plain files under `$PENNY_CUA_HOME` (default `~/.penny-cua`); there is no database, which keeps installs free of native builds on a Pi.

```text
config.json  vault/vault.json  auth/{tokens.json,audit.log}
tasks/<id>/{task.json,events.jsonl,artifacts/,downloads/}
profiles/<name>/   persistent Chromium profiles
run/               control socket and per-task browser config
```
