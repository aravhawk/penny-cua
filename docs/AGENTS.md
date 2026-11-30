# ACP agents, models and cost

penny-cua drives any agent that speaks [ACP](https://agentclientprotocol.com) over stdio. Pick one globally with `defaultAgent`, or per task with the `agent` field of `penny-cua run --agent`.

## Presets

`penny-cua agents` lists what is configured.

| Name | Launches | Notes |
| --- | --- | --- |
| `command-code` (default) | `cmd acp` | Log in once with `cmd login`. Default model `deepseek/deepseek-v4.1-flash`. Verified against Command Code 1.93: handshake, session setup, model switching. |
| `opencode` | `opencode acp` | From OpenCode's docs; not exercised. |
| `gemini-cli` | `gemini --acp` | Flag verified in gemini-cli 0.71. |
| `claude-code` | `npx -y @agentclientprotocol/claude-agent-acp` | ACP adapter for Claude Code. |
| `codex` | `npx -y @agentclientprotocol/codex-acp` | ACP adapter for Codex. |

Anything else needs only a command:

```json
{ "defaultAgent": "my-agent",
  "agents": { "my-agent": { "command": "/opt/agent/bin/agent", "args": ["--acp"], "env": { "AGENT_MODEL": "small" }, "modelSelect": "env:AGENT_MODEL" } } }
```

Entries under `agents` are merged over the preset of the same name, so `{"agents": {"command-code": {"model": "..."}}}` changes only the model.

`modelSelect` says how a model is applied: `session-config` (ACP `session/set_model` or a model config option, the default), `env:NAME`, `arg:--flag`, or `none`.

The agent runs as your OS user with a minimal environment (see [THREAT-MODEL.md](THREAT-MODEL.md)). `permissions` controls its ACP permission requests: `allow-computer-use` (default: browser, desktop and penny tools, plus writes inside the task directory), `allow-all`, or `deny-all`.

## Cost

Every task reports `usage`: tokens, dollars, steps. The dollar figure is the agent's own when it reports one (`costSource: "agent"`); otherwise tokens are priced with the agent's `pricing` (`"estimated"`); with no signal at all it is `"unknown"` and caps cannot be enforced, which is logged.

The token count is the agent's context size added up over its model calls, because every call re-reads the whole conversation; most of it is cheap cache hits, which is why a task that reports 240k tokens can cost under a cent. What penny-cua adds to that context on every call is small and covered by a size test (`src/engine/token-budget.test.ts`): about 2.8k tokens with no vault (a 17-tool browser set at about 1k, penny's own tools and skills at about 1.8k) and about 5.2k with a vault and a mailbox, down from about 13k when the full tool set and every skill were always sent. Skills and tools for the vault, email and payments are only offered when a vault, a mailbox or a Link login exists. Snapshots are the other big cost: they are compacted and capped at `browser.maxOutputChars`, and the agent is told to use `eval`, `read`, `selector` and `delta` instead of re-snapshotting a whole page.

When the agent stops at its plan's usage or rate limit (Claude Code's 5-hour limit, a Command Code plan running out) instead of finishing, the task fails with an error that says so, rather than passing the notice off as a result. Run it again once the limit resets.

Caps are enforced by the engine whatever the agent does: `limits.maxSteps`, `limits.timeoutSec`, `limits.budgetUsd` per task and `limits.dailyBudgetUsd` across tasks. A task can lower these but not raise them.

## Off-peak scheduling

DeepSeek is cheaper outside **01:00-04:00 and 06:00-10:00 UTC, Monday to Friday**. `schedule.offPeak.mode`:

* `hint` (default): `penny-cua run` notes when peak pricing applies; `penny-cua offpeak` prints the windows and the next off-peak start.
* `defer`: tasks submitted with `scheduleHint: "off_peak"` (or `run --off-peak`) wait for the next off-peak window, up to `maxDelaySec`.
* `off`.

The windows are configurable (`peakWindowsUtc`) for other providers.

## Command Code Go

The cheapest setup I know is Command Code's Go plan with DeepSeek V4.1 Flash. When this was written the plan was $1 a month plus payment fees and included about $10 of usage credit, and Flash cost about $0.15 input and $0.60 output per million tokens off-peak ($0.30 and $1.20 at peak). Check [commandcode.ai/pricing](https://commandcode.ai/pricing) for current terms. This is not sponsored and has no affiliation with Command Code.
