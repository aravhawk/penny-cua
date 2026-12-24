# ACP agents, models and cost

penny-cua drives any agent that speaks [ACP](https://agentclientprotocol.com) over stdio. Pick one globally with `defaultAgent`, or per task with the `agent` field of `penny-cua run --agent`.

## Presets

`penny-cua agents` lists what is configured.

| Name | Launches | Notes |
| --- | --- | --- |
| `command-code` (default) | `cmd acp` | Log in once with `cmd login`. Default model `deepseek/deepseek-v4.1-flash`. Verified against Command Code 1.93: handshake, session setup, model switching. |
| `fx` | `fx --context-limit mcp_selected_schema_bytes=262144 acp --provider gateway --permission-mode ask` | Vercel's fx on AI Gateway. Log in once with `fx login vercel`. Default model `deepseek/deepseek-v4.1-flash`, billed to [Token Pass](#vercel-token-pass). Verified against fx 0.0.21: handshake, model selection, a browser task. |
| `opencode` | `opencode acp` | From OpenCode's docs; not exercised. |
| `codex` | `npx -y @agentclientprotocol/codex-acp` | ACP adapter for Codex. |
| `claude-code` | `npx -y @agentclientprotocol/claude-agent-acp` | ACP adapter for Claude Code. |

Gemini CLI no longer has a preset. It still speaks ACP, so `{"agents": {"gemini-cli": {"command": "gemini", "args": ["--acp"], "modelSelect": "arg:--model"}}}` runs it.

Anything else needs only a command:

```json
{ "defaultAgent": "my-agent",
  "agents": { "my-agent": { "command": "/opt/agent/bin/agent", "args": ["--acp"], "env": { "AGENT_MODEL": "small" }, "modelSelect": "env:AGENT_MODEL" } } }
```

Entries under `agents` are merged over the preset of the same name, so `{"agents": {"command-code": {"model": "..."}}}` changes only the model.

`modelSelect` says how a model is applied: `session-config` (ACP `session/set_model` or a model config option, the default), `env:NAME`, `arg:--flag`, or `none`.

The agent runs as your OS user with a minimal environment (see [THREAT-MODEL.md](THREAT-MODEL.md)). `permissions` controls its ACP permission requests: `allow-computer-use` (default: browser, desktop and penny tools, plus writes inside the task directory), `allow-all`, or `deny-all`.

## Model policy

penny-cua runs one small, cheap model for everything, vision included, and never reaches for a large one. On Command Code's Go plan that means:

* **One model**: `deepseek/deepseek-v4.1-flash`, pinned in the `command-code` preset. It reads the accessibility tree, looks at screenshots (it takes image input) and does the retries when stuck, so one prompt cache stays warm and nothing is handed between contexts. `cmd acp` takes no model flag; penny-cua selects it over ACP (`session/set_config_option` for the `model` option, else `session/set_model`), and `cmd` rejects ids it does not offer. A pinned model that cannot be selected **fails the task** with the agent's reason instead of running on whatever the agent's default is. Change it with `agents.command-code.model` (`cmd --list-models` shows the ids). `penny-cua doctor` shows the effective model. Command Code lists it as "DeepSeek V4.1 Flash (latest)" and has no separate "1017" id; that the latest build is the 1017 one is expected but not verified.
* **Vision**: asked only when a rule fires: the task names a map, chart, canvas, seat, colour picker, image or captcha; the accessibility snapshot has no labelled control; or the agent repeats an action with no change or hits two element errors in a row. The browser proxy takes an annotated screenshot (`screenshot --annotate`, label N is ref @eN) and appends it to the tool result that triggered it, with a short legend of the labelled elements, so the same model in the same session sees it. The first look at a page state is shrunk so its longest side is `vision.lowPx` (512); a second look at the same page state is full size. The model answers by choosing @refs, never pixel coordinates. Fields the vault filled and password inputs are blurred before the screenshot is taken. At most `vision.maxCalls` (6) per task. There is no pre-submit screenshot check by default, because the agent's own model could only answer it on a turn of its own; it exists only when `vision.model` is set.
* **Escalation**: when the agent is still stuck after a look, penny-cua cancels the prompt, sets the session's reasoning effort to `escalation.effort` (default `max`) over `session/set_config_option` (the `effort` option), and prompts again with an annotated screenshot and the failure reason. After `escalation.steps` (8) tool calls, or when the turn ends, the effort it replaced comes back. At most `escalation.maxPerTask` (2) times. The session and its history carry over and the model does not change. If the agent offers no such effort level, the retry still runs with the screenshot.
* **Optional second model, off by default**: `vision.model` sends looks to that model in its own `cmd acp` session instead (it answers with @refs, has no tools, and also runs the pre-submit check), and `escalation.model` switches the model for the retry as well. For example `z-ai/glm-5.3-flash`, which leads on OSWorld desktop tasks and may suit agent-desktop work. Both cost a context hand-off and a cold cache, which is why neither is a default.

**No large model is ever a default or an escalation target.** `vision.model` and `escalation.model` are rejected at load time when they name Sonnet, Opus, Fable, GPT-6 Sol or Astra, GPT-5.5, any `-pro` or `-max` model, GLM-5.3 (non-Flash) and similar. Claude Haiku 5.5 and GPT-6 Luna are allowed only if you set them yourself; Haiku needs Command Code's GOAT plan and is not on Go. Both features apply to the `command-code` agent (`vision.agent` and `escalation.agent`).

Context stays append-only so the provider's prompt cache keeps hitting: the first prompt and the tool list are fixed for a task, a screenshot is appended to the tool result that triggered it, and snapshots after the first on the same page are sent as diffs of the interactive-only tree, each capped at `browser.maxOutputChars` (6,000 characters, about 1.5k tokens). A screenshot costs about width x height / 750 input tokens (roughly 230 at 512px).

`penny-cua run` prints, per task, the steps under each model, vision calls and escalations next to turns and cost; the same fields are in `usage` (`models`, `visionCalls`, `escalations`).

## Cost

Every task reports `usage`: tokens, dollars, steps. Tokens are split into `inputTokens` (read fresh), `cachedTokens` (served from the prompt cache) and `outputTokens`; `totalTokens` is their sum. `penny-cua run` prints the split and the task log shows it for each agent prompt. The dollar figure is the agent's own when it reports one (`costSource: "agent"`); otherwise tokens are priced with the agent's `pricing` (`"estimated"`); with no signal at all it is `"unknown"` and caps cannot be enforced, which is logged.

The token count is the agent's context size added up over its model calls, because every call re-reads the whole conversation; almost all of it is cached input, which is why a task that reports 240k tokens can cost under a cent. Command Code's own system prompt and built-in tools are sent by its servers on every call and are not visible to penny-cua; they are part of that total. What penny-cua adds to that context on every call is small and covered by a size test (`src/engine/token-budget.test.ts`): about 2.8k tokens with no vault (a 17-tool browser set at about 1k, penny's own tools and skills at about 1.8k) and about 5.2k with a vault and a mailbox, down from about 13k when the full tool set and every skill were always sent. Skills and tools for the vault, email and payments are only offered when a vault, a mailbox or a Link login exists. Snapshots are the other big cost: they are compacted and capped at `browser.maxOutputChars`, and the agent is told to use `eval`, `read`, `selector` and `delta` instead of re-snapshotting a whole page.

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

## Vercel Token Pass

The `fx` preset runs [Vercel's fx](https://github.com/vercel-labs/fx) against AI Gateway with DeepSeek V4.1 Flash, one of [Token Pass](https://vercel.com/docs/ai-gateway/token-pass)'s featured models. When this was written Token Pass was $5 a month per team for an allowance worth $50 of DeepSeek V4.1 Flash at its off-peak list price ($100 measured at DeepSeek's on-peak rates), capped at 20% of the allowance per 5-hour window. Token Pass Plus ($20) doubles that and drops the window. Token Pass bills DeepSeek at the off-peak rate around the clock, so off-peak scheduling saves nothing on this agent.

* **Login**: `fx login vercel` with an account on the team that has Token Pass. penny-cua starts agents with a minimal environment, so an `AI_GATEWAY_API_KEY` exported from your shell (what `vercel ai-gateway setup --agent fx` does) does not reach fx. Use the Vercel login.
* **Model**: `deepseek/deepseek-v4.1-flash` follows the latest snapshot (1214 when this was written). Pin `deepseek/deepseek-v4.1-flash-1214` or `-1017` with `agents.fx.model`. fx sends its own session titles and vision fallback to `zai/glm-5.3-flash`, also a featured model.
* **Permissions**: the preset starts fx in `ask` mode, so its permission requests go to penny-cua's `permissions` policy. fx's default `auto` mode would send every MCP tool call, which means every browser step, to a review model first. The preset also raises fx's limit on always-loaded MCP tool schemas from 64 KiB to 256 KiB so that all of penny-cua's tools are offered from the start.
* **Cost**: `usage` is estimated at the list price ($0.15 input, $0.003 cached, $0.60 output per million tokens). That is what a task draws from the allowance and what it costs once the allowance falls back to AI Gateway credits, not what you pay for the subscription.
* **Limits**: when the 5-hour window or the month runs out, a standard credential falls back to paid AI Gateway credits. A Token Pass-scoped key fails instead with "Your Vercel Token Pass 5-hour limit is used up" or "credits are used up", and the task fails as a usage-limit stop.
* Escalation runs only while `escalation.agent` (default `command-code`) drives the task. Set it to `fx` to escalate fx tasks. `vision.agent` matters only when `vision.model` is set.

Check [Vercel's Token Pass docs](https://vercel.com/docs/ai-gateway/token-pass) for current terms. This is not sponsored either.
