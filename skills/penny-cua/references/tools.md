# penny-cua MCP tool reference

This covers every tool penny-cua's MCP server offers. Tools a token's scopes do not allow are not listed at all. Every tool returns one JSON text block, and `get_artifacts` can append images after it.

## Contents

- Task tools (scope `tasks`): `start_task`, `wait_task`, `get_task`, `answer_question`, `send_message`, `cancel_task`, `list_tasks`, `get_artifacts`
- Vault tools (scopes `vault:read` and `vault:write`): `vault_list`, `vault_show`, `vault_add`, `vault_update`, `vault_remove`
- Task view, statuses, errors, resources, webhooks

## start_task

Starts a task and returns the task view. Without `wait` it returns at once with status `queued` or `running`.

| Argument | Type | Notes |
| --- | --- | --- |
| `prompt` | string, 1-20000 chars | Required. Goal, success criteria and what to return. |
| `startUrl` | URL | Page to open first. |
| `profile` | `[A-Za-z0-9._-]{1,64}` | Persistent browser profile (cookies, logins). Default `default`. |
| `maxSteps` | int 1-1000 | Tool-call cap. Default `limits.maxSteps` (80). |
| `timeoutSec` | int 10-86400 | Wall-clock cap, not counting time waiting for a human. Default `limits.timeoutSec` (1200). |
| `budgetUsd` | number > 0, at most 1000 | Ends with `budget_exceeded` when reached. Default `limits.budgetUsd` (none). |
| `outputSchema` | JSON Schema object | `result.data` should match it. `finish_task` rejects a non-matching `success` a few times, then accepts it with a warning. |
| `callbackUrl` | URL | Webhook for `task.finished` and `task.waiting_input`. |
| `headless` | boolean | Overrides `browser.headless`. |
| `allowedDomains` | string[] (max 50) | Restricts navigation to these domains and their subdomains. penny-cua enforces it, so it works with any `profile`. |
| `resumeFrom` | task id | Continues that task's agent session and browser (same tab and page). The new prompt is the next instruction. |
| `scheduleHint` | `now` or `off_peak` | `off_peak` defers the start only when `schedule.offPeak.mode` is `defer`. |
| `wait` | seconds, 0 up to the cap (90, or less when `server.requestTimeoutMs` is low) | Long-polls until the task finishes or asks a question. |

The agent and model are server config (`defaultAgent`), not arguments.

## wait_task

`wait_task({"task_id": "...", "timeout_sec": 60, "until": "done_or_question"})`

- `timeout_sec` defaults to 60 and is capped at 90.
- `until` is `done_or_question` (the default, returns on a question too) or `done`.
- A timeout returns the current state, not an error.

## get_task

`get_task({"task_id": "...", "include_events": true, "after_seq": 0, "event_limit": 25})`

A cheap, non-blocking read of the task view plus the prompt (cut to 400 chars). With `include_events` you also get recent events (messages, tool calls, logs; default 25, max 200, newest last). Pass `after_seq` to read only new events.

## answer_question

`answer_question({"task_id": "...", "question_id": "...", "value": "..."})`, with `value` up to 2000 chars.

| Question kind | Accepted values |
| --- | --- |
| `code`, `text` | any text |
| `choice` | one of `options` |
| `approval` | `done`, `cannot` (`approved` and `denied` are also accepted) |
| `payment` | `approved` (re-check Link; it does not approve), `denied` (cancel) |

Errors (codes in the Errors section below):
- `conflict` when the task has no open question, when `question_id` is not the open one, or when the question has expired.
- `invalid_input` for a value the kind does not accept.

## send_message

`send_message({"task_id": "...", "text": "..."})`, with `text` up to 4000 chars. Delivers an extra instruction to the running agent. On a queued task it is appended to the prompt. On a finished task it fails with `conflict`. Use `answer_question` for questions.

## cancel_task

`cancel_task({"task_id": "...", "reason": "..."})`, with `reason` optional and up to 200 chars. Stops a queued or running task. On a finished task it just returns the final state.

## list_tasks

`list_tasks({"status": ["running", "waiting_input"], "limit": 20})`

Newest first. Each row has `id`, `status`, `prompt` (80 chars), `created_at`, `cost_usd`, and `needs_answer: true` when a question is open. Without `admin` you see only tasks started under your token's client name.

## get_artifacts

`get_artifacts({"task_id": "...", "include_data": true})`

Each artifact has `id`, `name`, `kind`, `mime`, `bytes`, `created_at` and `resource_uri`. `kind` is one of `screenshot`, `data`, `file`, `download`, `summary` or `log`.

With `include_data`:
- Text and JSON artifacts up to 32 KB get a `text` field, up to 128 KB in total.
- Up to 4 images of at most 1 MB come back as image content, and the entry gets an `image_index`.
- Everything else is read as an MCP resource (8 MB cap).

## Vault tools

Every vault tool returns previews (id, kind, label, site, field names, masked hints such as `a***@example.com`, tags, timestamps), never a stored value.

- `vault_list` (`vault:read`): `vault_list({"query": "github", "kind": "login", "site": "github.com"})`. Returns `{count, entries}`. Use the label in prompts.
- `vault_show` (`vault:read`): `vault_show({"id": "sec_k3j9x0a1b2c3"})`. Returns `{entry}` for one id.
- `vault_add` (`vault:write`): `vault_add({"kind": "login", "label": "GitHub", "site": "github.com", "fields": {"username": "..."}, "generate": {"field": "password"}, "tags": []})`. Returns `{added}`. `generate` makes the password on the server, so it never passes through your conversation. Any value you put in `fields` does, so for an existing password prefer asking the user to run `penny-cua vault add login --label GitHub --site github.com` on the host. An entry with the same kind, label and site already there fails with `vault_conflict`. Pass `overwrite: true` to replace it (same id, all fields replaced), which returns `{replaced}`.
- `vault_update` (`vault:write`): `vault_update({"id": "sec_k3j9x0a1b2c3", "label": "GitHub (work)", "site": "github.com", "tags": ["work"], "fields": {"username": "..."}, "remove_fields": ["totp"]})`. New fields are added. Changing a field that already has a value needs `overwrite: true`, for example `vault_update({"id": "sec_k3j9x0a1b2c3", "generate": {"field": "password"}, "overwrite": true})` to rotate a password. `replace_fields: true` keeps only the fields you pass. `"site": ""` removes the site. The kind cannot change. Returns `{updated, fields_set, fields_removed}`.
- `vault_remove` (`vault:write`): `vault_remove({"id": "sec_k3j9x0a1b2c3"})`. Returns `{removed: true, id, kind, label}`, or `{removed: false, reason: "not_found"}` for an unknown id, so retrying is safe.
- Kinds are `login` (username, password, url, totp), `totp` (seed, issuer, account), `api_key` (key, service), `note` (text) and `generic` (any lowercase field names). Each entry keeps its required field: login password or totp, totp seed, api_key key, note text. Cards are never stored, and TOTP seeds cannot be generated.
- Ids, field names, labels, tags and sites are checked: ids look like `sec_...`, field names are lowercase letters, digits and `_`, and a site must be a hostname or a URL on one.
- These tools fail with `vault_locked` (423) when the server cannot open the vault and `vault_not_initialized` (404) before `penny-cua vault init`. Only the host owner can fix either (see `penny-cua-setup`).

## Task view

Every task tool returns this shape:

```json
{
  "needs_answer": { "question_id": "q_8f2", "kind": "code", "prompt": "GitHub texted a 6-digit code to the number ending 42. What is it?", "expires_at": "2026-11-30T06:00:00.000Z" },
  "id": "task_k3j9x0a1b2c3",
  "status": "waiting_input",
  "next": "A human decision is needed: call answer_question with this question_id.",
  "result": { "outcome": "success", "summary": "...", "data": {}, "artifactIds": [] },
  "error": "...",
  "last_activity": "...",
  "usage": { "steps": 12, "turns": 7, "actions": 15, "models": {}, "vision_calls": 0, "escalations": 0, "cost_usd": 0.0042, "cost_source": "agent", "total_tokens": 240000 },
  "agent": "command-code",
  "created_at": "...", "started_at": "...", "finished_at": "...", "not_before": "..."
}
```

- `needs_answer` appears only while a question is open. A `payment` question also has `payment` (`amount`, `currency`, `merchant`, `url`, `approvalUrl`), and a question may have `screenshot_artifact_id`.
- `result` appears once the task has ended. `error` appears on non-success terminal states.
- `cost_source` is `agent` (reported by the agent), `estimated` (from token pricing) or `unknown`.

## Statuses

| Status | Meaning |
| --- | --- |
| `queued` | Waiting for a slot, or deferred to off-peak (`not_before`). |
| `running` | The agent is working. |
| `waiting_input` | Paused on `needs_answer`. |
| `succeeded` | Ended normally. Check `result.outcome`, which may be `partial`. |
| `failed` | Agent failure or `outcome: failure`. The reason is in `error` and `result.summary`. |
| `cancelled` | Stopped by `cancel_task`. |
| `timed_out` | Hit `timeoutSec`. |
| `budget_exceeded` | Hit `budgetUsd` or `limits.dailyBudgetUsd`. |
| `step_limit` | Hit `maxSteps`. |

## Errors

Tool errors come back as `isError` with `{"error": {"code": "...", "message": "..."}}`.

| Code | Meaning |
| --- | --- |
| `not_found` | Unknown task id, or a task owned by another client. |
| `invalid_input` | A bad argument or answer. |
| `conflict` | Wrong question, expired question, or a finished task. |
| `queue_full` | More than `limits.maxQueued` (50) tasks queued. |
| `vault_locked` | The vault is locked on the host. |
| `vault_not_initialized` | No vault exists on the host yet. |
| `vault_not_found` | Unknown vault id, or a field `vault_update` was asked to remove that the entry does not have. |
| `vault_conflict` | `vault_add` found an entry with the same kind, label and site, or `vault_update` would change an existing field. Retry with `overwrite: true` if that is intended. |
| `internal` | A server-side error. The message carries a request id that matches the server log. |

Over HTTP, a missing or bad token is rejected before any tool runs (401), and repeated failures lock the IP or token prefix out for a while.

## Resources

- `penny://tasks/{id}`: the task view as JSON.
- `penny://tasks/{id}/artifacts/{artifactId}`: one artifact. Text comes inline, binary as base64, up to 8 MB.

## Webhooks

`callbackUrl` (or the server default `callbacks.url`) receives a POST of `{event, task, question?, deliveredAt}` for `task.finished` and `task.waiting_input`.

- Headers are `X-Penny-Event`, `X-Penny-Delivery` and `X-Penny-Timestamp` (unix seconds).
- With `callbacks.secret` set there is also `X-Penny-Signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body>`. Reject stale timestamps.
- URLs must be https (or loopback) and must not resolve to private addresses unless the host is listed in `callbacks.allowedHosts`.
