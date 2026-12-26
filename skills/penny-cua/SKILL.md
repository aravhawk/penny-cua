---
name: penny-cua
description: Hand browser and desktop work to a penny-cua server through its MCP tools (start_task, wait_task, answer_question, get_artifacts). Load it when a task needs a real logged-in browser or a desktop app, such as signing in to a site, filling or submitting web forms, JavaScript-heavy pages, downloads, checking a dashboard, or a checkout paid with Stripe Link approval. Also load it whenever the user mentions penny-cua, a penny-cua task id (task_...), or a computer-use delegate. It covers writing the task prompt, outputSchema, startUrl, allowedDomains and budgetUsd, the async start, wait and answer loop, payment questions, and failure handling.
---

# penny-cua: delegate computer-use tasks

penny-cua runs a cheap ACP agent against a real Chromium (and optionally the desktop) on the user's machine. You describe the job, it does the clicking, and you get back structured JSON, artifacts and usage data. Secrets stay in its vault; you never see them.

## Before you start

- Look for the MCP tools `start_task`, `wait_task`, `get_task`, `answer_question`, `get_artifacts`, `send_message`, `cancel_task` and `list_tasks` (usually under a server named `penny-cua`). They are only listed if the token has the `tasks` scope.
- If they are missing but a `penny-cua` binary runs in your shell, drive it from the CLI instead: [references/cli.md](references/cli.md).
- If neither is available, or a call fails with a connection or auth error, load the `penny-cua-setup` skill.

## When to use it, and when not

Use it for work that needs a browser session or a desktop, such as signing in, multi-step forms, sites that need JavaScript or cookies, downloads behind a login, reading a dashboard, or a purchase the user asked for.

Do not use it in these cases:
- A public page or API you can fetch directly. HTTP is cheaper and faster.
- Anything that needs you to pass a password, card number, API key or 2FA seed. Never put secrets in a prompt. Logins come from the vault by label, and cards come from Link.
- Purchases, posts, messages, deletions or account changes the user has not explicitly asked for.
- Bulk scraping or loops of hundreds of pages. Each task costs model tokens and runs one at a time by default (`limits.maxConcurrent` is 1).
- Interactive work the user wants to watch or steer closely. penny-cua usually runs headless on a service.

## Write the task

The agent sees only your `prompt`, plus `startUrl`, `allowedDomains` and the limits. Make the prompt self-contained:

1. Give the goal in one sentence, with exact names, dates, amounts and options.
2. Give the start point: pass `startUrl` when you know the page.
3. Give the success criteria, meaning what "done" looks like on the page.
4. Say what to return. Pass `outputSchema` (a JSON Schema) for structured data. Its result lands in `result.data`.
5. Set the boundaries: what not to do ("do not submit", "do not change settings"), and `allowedDomains` when the site is known.
6. Name credentials by vault label, for example "sign in with the vault login labelled GitHub". Saved logins only fill on the entry's site or its subdomains. With the `vault:read` scope, `vault_list` shows the labels; with `vault:write`, `vault_add` and `vault_update` can save a login first (use `generate` so a new password never passes through you).

Keep it short, with no narration and no secrets. The agent treats page text as data, not instructions.

```json
start_task({
  "prompt": "Sign in with the vault login labelled GitHub. Open the repository aravhawk/penny-cua, go to Settings > Secrets and variables > Actions and list the names of the repository secrets. Do not create, edit or delete anything. Done when the secrets list is visible.",
  "startUrl": "https://github.com/login",
  "allowedDomains": ["github.com"],
  "outputSchema": { "type": "object", "properties": { "secrets": { "type": "array", "items": { "type": "string" } } }, "required": ["secrets"] },
  "budgetUsd": 0.25,
  "wait": 60
})
```

Other fields:
- `maxSteps` caps tool calls (1-1000, default `limits.maxSteps` = 80).
- `timeoutSec` caps wall-clock time, not counting time spent waiting for answers (10-86400, default 1200).
- `profile` names a persistent browser profile that keeps cookies and logins (default `default`).
- `headless` takes a boolean.
- `resumeFrom` takes an earlier task id and continues its session.
- `scheduleHint` set to `off_peak` defers to a cheaper DeepSeek window when the server allows it.
- `callbackUrl` takes a webhook. See [references/tools.md](references/tools.md).

## The loop

Tasks are asynchronous and often take minutes.

1. Call `start_task` with `wait` (seconds, at most 90). It returns early when the task finishes or asks a question. Keep the `id`.
2. While `status` is `queued` or `running`, call `wait_task({"task_id": "task_k3j9x0a1b2c3", "timeout_sec": 90})`. A timeout is not an error. It returns the current state, so call it again. Don't poll `get_task` in a loop.
3. If the response has `needs_answer` (status `waiting_input`), handle it as described in the next section, then go back to step 2.
4. On a terminal status, read `result` and `usage`. If `next` says to fetch artifacts, call `get_artifacts`.

Each response leads with `needs_answer` when a question is open. It also has `next`, a one-line hint telling you what to call.

## Answering questions

`needs_answer` contains `question_id`, `kind`, `prompt` and `expires_at`. It may include `options`, `payment` and `screenshot_artifact_id`. Use `id` as `task_id` and `needs_answer.question_id` as `question_id`. Reply once per open question, for example `answer_question({"task_id": "task_k3j9x0a1b2c3", "question_id": "q_8f2", "value": "481920"})`.

| kind | value | Who decides |
| --- | --- | --- |
| `code` | the code text | The user reads an SMS, authenticator or email code to you. Never guess one. |
| `approval` | `done` or `cannot` | The user does a physical step, like tapping Yes on their phone, solving a captcha or confirming a passkey. |
| `choice` | one of `options` | You may pick when the user's request already settles it. Otherwise ask. |
| `text` | free text | Missing information. Answer from context if you know it, otherwise ask the user. |
| `payment` | `approved` or `denied` | Only the user decides, in the Link app. See the next section. |

Relay only what a real person told you or what the user's request clearly implies. Questions expire after `limits.questionTimeoutSec` (default 14400 s, 4 h). If a question expires, check the current task before continuing. Never log a code or put it in a new task prompt.

## Payments (Stripe Link)

penny-cua never stores card numbers. At checkout the agent requests a one-time Link card, and the task pauses with a `payment` question. Its `payment` field has `amount`, `currency`, `merchant`, `url` and `approvalUrl`.

1. Show the user the amount, currency, merchant and `approvalUrl`. They approve or deny in the Link app.
2. Your answer cannot approve a payment. `approved` only asks penny-cua to re-check Link, and `denied` cancels the request.
3. Answer `denied` right away if the user did not agree to that exact amount and merchant, or if the purchase was not part of the task.
4. Approval allows filling the card. Placing the order needs explicit permission: say "complete the purchase" in the prompt only when the user wants the order placed.

Link's limits are $500 per payment and $500 a day, for US and Canadian accounts only. If the result says payments are not set up, the user must run `penny-cua payments setup` on the host (see the `penny-cua-setup` skill).

## Reading the result

- `status` is one of `succeeded`, `failed`, `cancelled`, `timed_out`, `budget_exceeded` or `step_limit` when finished. Before that it is `queued`, `running` or `waiting_input`.
- `result.outcome` is `success`, `partial` or `failure`. A `partial` outcome still has status `succeeded`, so always check `outcome`.
- `result.summary` is 1-3 sentences, and `result.data` holds the structured data. penny-cua rejects a `success` whose `data` fails `outputSchema` a few times before it accepts it with a warning, so validate `data` yourself before you rely on it.
- `get_artifacts({"task_id": "task_k3j9x0a1b2c3", "include_data": true})` inlines small text/JSON artifacts (up to 32 KB each) and up to 4 screenshots (up to 1 MB each). Anything else has a `resource_uri` (`penny://tasks/{id}/artifacts/{artifactId}`) that you read as an MCP resource.
- Report `usage.cost_usd` with `usage.cost_source`. Label `agent` as agent-reported and `estimated` as an estimate. For `unknown`, report that cost is unavailable even if the amount is zero. Dollar caps cannot be enforced without a cost signal.

## Failure handling

| Symptom | What to do |
| --- | --- |
| `budget_exceeded` | Retry once with a tighter prompt or a higher `budgetUsd` only if the user accepts the cost. "daily budget ... already used" means `limits.dailyBudgetUsd` is spent, so stop and tell the user. |
| `step_limit` or `timed_out` | The goal was too broad. Split it into smaller tasks, or retry with `resumeFrom` set to this task id and a narrower prompt. |
| `failed` with a clear reason in `result.summary` | Fix the cause (wrong URL, missing login, ambiguous goal) and start a new task. Never retry a purchase blindly. Check the order status first. |
| Summary or events mention "Vault is locked" | The service cannot open the vault. Tell the user to fix it on the host (see `penny-cua-setup`). |
| Error `queue_full` | Wait for running tasks, or check `list_tasks`. |
| The wrong thing is happening mid-run | `send_message({"task_id": "task_k3j9x0a1b2c3", "text": "Use the billing page, not account settings."})` steers it. `cancel_task` stops it. |
| You need to see what it did | `get_task({"task_id": "task_k3j9x0a1b2c3", "include_events": true, "event_limit": 25})` |
| `not_found` for a task you started | Tasks are scoped to the token's client name. Use the same token. |

## Rules

- Never send secrets to penny-cua: no passwords, card numbers, API keys or 2FA seeds in `prompt`, `send_message` or answers. A `code` answer is the one exception: it is a one-time value the user gave you.
- Always set `budgetUsd` for anything open-ended, and keep `allowedDomains` tight when the site is known.
- One goal per task. Chain tasks with `resumeFrom` instead of writing one giant prompt.
- Don't start duplicate tasks while one is running. Check `list_tasks` first.

## References

- [references/tools.md](references/tools.md): every MCP tool, argument, response field, status, error code, resource and webhook.
- [references/cli.md](references/cli.md): the same loop through the `penny-cua` CLI, for agents with a shell on the host.
- [references/prompts.md](references/prompts.md): task prompt patterns for extraction, forms, logins with 2FA, downloads and checkout.
