# Engine

Task lifecycle: queue, ACP agent sessions, tool relay, human-in-the-loop, caps, notifications. Code is in `src/engine`.

```
createEngine(deps) ──▶ PennyEngine (Engine + start())
   ├─ store.ts        tasks/<id>/{task.json,events.jsonl,session.json,artifacts/,downloads/}; atomic writes, redacted
   ├─ ledger.ts       rolling 24 h spend (ledger.json) for limits.dailyBudgetUsd
   ├─ runner.ts       one TaskRun per task: browser env → ACP session → turn loop → outcome + summary.json
   ├─ acp/            client (spawn + stdio JSON-RPC), presets, allowlisted env, permission policy, usage meter
   ├─ hitl.ts         question broker (waiting_input, answer validation, timeouts)
   ├─ tools/          loopback RPC server, stdio MCP relay (`penny-cua tools-mcp`), built-in tools
   ├─ prompt.ts       prompts/*.md + task section; user overrides in paths.skillsDir
   ├─ schedule.ts, cron.ts, webhook.ts, notifiers/   ops
   └─ control.ts      unix socket in run/ used by `penny-cua tasks answer|cancel`
```

## Behaviour worth knowing

* **Caps** are enforced by the engine, not the agent. `maxSteps` counts tool calls (`finish_task` is free); at the cap the ACP turn is cancelled and the task ends `step_limit`. Wall-clock time excludes time spent in `waiting_input`. Budget is checked on every `usage_update`/prompt response against the per-task cap (`min(spec.budgetUsd, limits.budgetUsd)`) and the rolling daily cap. Spec values can lower a limit but never raise it above `config.limits`.
* **Usage**: agent-reported USD cost (`usage_update.cost`) wins (`costSource: "agent"`); otherwise reported tokens (`_meta.usage`, then `usage` on the prompt response; the agent's input count includes cache reads, which penny-cua reports as `cachedTokens` and prices at `cachedPerMTok`) priced with `AgentConfig.pricing` (`"estimated"`); otherwise context size and output length are priced the same way. No signal means `"unknown"` and a one-time warning that caps cannot be enforced.
* **Models**: `usage.models` counts tool calls per model, `usage.visionCalls` the screenshots shown to the model and `usage.escalations` the stuck retries. A stuck signal from the browser proxy (`POST /stuck`) cancels the current prompt, raises the session's reasoning effort with `session/set_config_option` (and switches the model only if `escalation.model` is set), and sends a new prompt with a screenshot; when the retry ends the effort comes back. `POST /look` only counts a look and tells the proxy to take the screenshot itself (or returns a helper model's answer when `vision.model` is set). A pinned model that cannot be selected fails the task. See [AGENTS.md](AGENTS.md#model-policy).
* **Finishing**: `finish_task` ends the run (the agent gets 2.5 s to stop, then is cancelled). If a turn ends without it, the agent is reminded in the same session, up to twice (steps, time and budget caps still apply); if it still does not call it, the task fails with `agent stopped without finishing` and the last agent message goes into the failure summary. A turn that ends without `finish_task` is never a success.
* **Steering** (`sendMessage`): a queued task gets the text appended to its prompt; a running task gets it as an extra `session/prompt` right after the current turn ends (ACP has no mid-turn injection).
* **Resume** (`spec.resumeFrom`): `session/resume`, else `session/load` (history replay is ignored), else a fresh session whose prompt carries the earlier request and summary. The agent keeps the original session cwd.
* **Crash recovery**: at startup tasks left `running`/`waiting_input` are re-queued once if the agent supports resuming their session, otherwise failed with "daemon restarted ...". Shutdown leaves them on disk for the next start to recover.
* **HITL**: one open question per task; answers are validated per kind (choice must be an option, approval is done/cannot/approved/denied, payment approved/denied; a payment is approved by Link, so the answer only re-checks or cancels). A question can be withdrawn by the code that asked it, which resumes the task without an answer. `code` answers are never persisted. A timeout returns an error result to the agent's tool call; the task keeps running.
* **Security**: the agent gets an allowlisted env and runs in its own process group in the task directory; permission requests follow `AgentConfig.permissions`; the RPC server listens on 127.0.0.1 with a per-task bearer token, checks Host/Origin and redacts every result; `/redact` serves the browser proxy.
